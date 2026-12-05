import { EVENT_TYPES, type EventType, type NotificationChannel, type Platform } from "../../shared/model.ts"
import type { Ctx } from "../context.ts"
import { newId, openJson, sealJson } from "../crypto.ts"
import type { UserRow } from "../db/rows.ts"
import { ApiError, conflict, invalid, notFound } from "../errors.ts"
import { readCapped, safeFetch } from "../net/http.ts"
import { directMessage } from "../platforms.ts"
import { administeredWorkspace, getUser, getWorkspace, isWorkspaceAdmin } from "./acl.ts"
import { dispatcherFor } from "./egress.ts"
import { getIntegration, integrationFor } from "./integrations.ts"

type Kind = NotificationChannel["kind"]
export type ChannelRow = {
  id: string
  owner_kind: "user" | "workspace"
  owner_id: string
  kind: Kind
  integration_id: string | null
  config_encrypted: Buffer
  events: string
  enabled: number
}
export type ChannelInput = { label: string; url: string | null; events: string[]; enabled: boolean }
export type NewChannel = ChannelInput & { ownerKind: "user" | "workspace"; workspaceId: string | null; kind: Kind }
export type EventPayload = { event_type: EventType | "test"; workspace_name: string; session_title: string | null; console_url: string }

type WebhookConfig = { url?: string; label?: string }

const DM_PLATFORM: Partial<Record<Kind, Platform>> = { slack_dm: "slack", discord_dm: "discord" }
const KIND_LABEL: Record<Kind, string> = { webhook: "Webhook", slack_dm: "Slack DM", discord_dm: "Discord DM" }
const EVENT_LABELS: Record<EventPayload["event_type"], string> = {
  turn_completed: "Turn completed",
  plan_approval_needed: "Plan approval needed",
  credential_approval_needed: "Credential approval needed",
  mcp_approval_needed: "Connector approval needed",
  rollback_approval_needed: "Rollback approval needed",
  schedule_approval_needed: "Schedule approval needed",
  web_site_approval_needed: "Web app needs approval",
  classifier_halted: "Safety check paused the session",
  workspace_config_invalid: "Workspace needs attention",
  resource_revoked: "Connector access revoked",
  credential_revoked: "Credential access revoked",
  session_completed: "Scheduled run completed",
  session_failed: "Session failed",
  budget_or_timeout_reached: "Budget or time limit reached",
  quota_exceeded: "Disk quota exceeded",
  web_site_crashed: "Web app keeps crashing",
  web_vm_stopped: "Web apps stopped",
  test: "Test notification",
}
const TIMEOUT_MS = 10_000

const getChannel = (ctx: Ctx, id: string) => ctx.db.get<ChannelRow>("SELECT * FROM notification_channels WHERE id = ?", id)

export function channelView(ctx: Ctx, row: ChannelRow): NotificationChannel {
  const config = openJson<WebhookConfig>(ctx.key, row.config_encrypted)
  return {
    id: row.id,
    ownerKind: row.owner_kind,
    ownerId: row.owner_id,
    kind: row.kind,
    integrationId: row.integration_id,
    label: config.label || KIND_LABEL[row.kind],
    urlHost: config.url ? new URL(config.url).host : null,
    events: JSON.parse(row.events) as string[],
    enabled: !!row.enabled,
  }
}

function validEvents(events: string[]): string {
  const unique = [...new Set(events)]
  const known = unique.every((event) => (EVENT_TYPES as readonly string[]).includes(event))
  if (!unique.length || (!known && !(unique.length === 1 && unique[0] === "*"))) throw invalid("Choose at least one event, or all events.")
  return JSON.stringify(unique)
}

function webhookConfig(input: ChannelInput, previous: WebhookConfig): WebhookConfig {
  const url = input.url?.trim() || previous.url
  if (!url || !URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) throw invalid("Enter the webhook's http(s) URL.")
  return { url, label: input.label.trim().slice(0, 64) }
}

function owned(ctx: Ctx, actor: UserRow, id: string): ChannelRow {
  const row = getChannel(ctx, id)
  const live = getUser(ctx, actor.id)
  const workspace = row?.owner_kind === "workspace" ? getWorkspace(ctx, row.owner_id) : undefined
  const allowed =
    live && !live.disabled && row && (row.owner_kind === "user" ? row.owner_id === live.id : !!workspace && isWorkspaceAdmin(ctx, live.id, workspace))
  if (!row || !allowed) throw notFound("Notification channel")
  return row
}

export function createChannel(ctx: Ctx, actor: UserRow, input: NewChannel): string {
  return ctx.db.tx(() => {
    const platform = DM_PLATFORM[input.kind]
    if (input.ownerKind === "workspace" && platform) throw invalid("Workspaces can only notify a webhook.")
    const ownerId = input.ownerKind === "workspace" ? administeredWorkspace(ctx, actor, input.workspaceId ?? "").id : actor.id
    const integration = platform && integrationFor(ctx, platform)
    if (platform && !integration) throw conflict(`${KIND_LABEL[input.kind].replace(" DM", "")} is not connected. Ask a System Admin to add the integration.`)
    if (platform && ctx.db.get("SELECT 1 FROM notification_channels WHERE owner_kind = 'user' AND owner_id = ? AND kind = ?", ownerId, input.kind)) {
      throw conflict(`You already have a ${KIND_LABEL[input.kind]} channel.`)
    }
    const id = newId("nch")
    ctx.db.run(
      "INSERT INTO notification_channels (id, owner_kind, owner_id, kind, integration_id, config_encrypted, events, enabled) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      id,
      input.ownerKind,
      ownerId,
      input.kind,
      integration?.id ?? null,
      sealJson(ctx.key, platform ? {} : webhookConfig(input, {})),
      validEvents(input.events),
      input.enabled ? 1 : 0,
    )
    return id
  })
}

export function updateChannel(ctx: Ctx, actor: UserRow, id: string, input: ChannelInput): void {
  ctx.db.tx(() => {
    const row = owned(ctx, actor, id)
    const config = row.kind === "webhook" ? webhookConfig(input, openJson<WebhookConfig>(ctx.key, row.config_encrypted)) : {}
    ctx.db.run(
      "UPDATE notification_channels SET config_encrypted = ?, events = ?, enabled = ? WHERE id = ?",
      sealJson(ctx.key, config),
      validEvents(input.events),
      input.enabled ? 1 : 0,
      id,
    )
  })
}

export function deleteChannel(ctx: Ctx, actor: UserRow, id: string): void {
  ctx.db.tx(() => {
    owned(ctx, actor, id)
    ctx.db.run("DELETE FROM notification_channels WHERE id = ?", id)
  })
}

const slackSafe = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
const discordSafe = (text: string) => text.replace(/[\\[\]()<>`*_~|]/g, "\\$&")

const messageText = (payload: EventPayload, safe: (text: string) => string) =>
  `${EVENT_LABELS[payload.event_type]} · ${safe(payload.workspace_name)}${payload.session_title ? `: ${safe(payload.session_title)}` : ""}\n${payload.console_url}`

async function send(ctx: Ctx, row: ChannelRow, payload: EventPayload): Promise<void> {
  if (row.kind === "webhook") {
    const { url } = openJson<WebhookConfig>(ctx.key, row.config_encrypted)
    const response = await safeFetch(url!, {
      dispatcher: dispatcherFor(ctx, row.owner_kind === "workspace" ? { allow: "workspace", workspaceId: row.owner_id } : { allow: "global" }),
      method: "POST",
      headers: { "content-type": "application/json", "user-agent": "hortus" },
      body: JSON.stringify({ ...payload, text: messageText(payload, slackSafe), content: messageText(payload, discordSafe), allowed_mentions: { parse: [] } }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
      redirects: { max: 0 },
    })
    await readCapped(response, 64 * 1024)
    if (!response.ok) throw new ApiError(502, "notification_failed", `The webhook answered ${response.status}.`)
    return
  }
  const platform = DM_PLATFORM[row.kind]!
  const integration = getIntegration(ctx, row.integration_id)
  const mapped = ctx.db.get<{ external_id: string }>("SELECT external_id FROM user_external_ids WHERE user_id = ? AND platform = ?", row.owner_id, platform)
  if (!integration || !mapped)
    throw new ApiError(
      409,
      "notification_failed",
      `No ${KIND_LABEL[row.kind].replace(" DM", "")} account is linked to this user yet. Ask a System Admin to link it.`,
    )
  await directMessage(ctx, integration, mapped.external_id, messageText(payload, platform === "slack" ? slackSafe : discordSafe))
}

export async function testChannel(ctx: Ctx, actor: UserRow, id: string): Promise<void> {
  const row = owned(ctx, actor, id)
  const workspace = row.owner_kind === "workspace" ? getWorkspace(ctx, row.owner_id) : undefined
  const base = ctx.config.console.base_url.replace(/\/$/, "")
  try {
    await send(ctx, row, { event_type: "test", workspace_name: workspace?.name ?? "hortus", session_title: null, console_url: base })
  } catch (error) {
    if (error instanceof ApiError && error.code === "notification_failed") throw error
    throw new ApiError(502, "notification_failed", error instanceof Error ? error.message : "The notification could not be delivered.")
  }
}

export async function dispatchExternal(ctx: Ctx, workspaceId: string, recipientIds: string[], payload: EventPayload): Promise<void> {
  const rows = ctx.db
    .all<ChannelRow>(
      `SELECT * FROM notification_channels WHERE enabled = 1
         AND ((owner_kind = 'workspace' AND owner_id = ?) OR (owner_kind = 'user' AND owner_id IN (SELECT value FROM json_each(?))))`,
      workspaceId,
      JSON.stringify(recipientIds),
    )
    .filter((row) => {
      const events = JSON.parse(row.events) as string[]
      return events.includes("*") || events.includes(payload.event_type)
    })
  await Promise.all(
    rows.map((row) => send(ctx, row, payload).catch((error: Error) => console.error(`hortusd: notification channel ${row.id} failed: ${error.message}`))),
  )
}
