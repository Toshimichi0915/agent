import { createHash, createHmac, timingSafeEqual } from "node:crypto"
import { z } from "zod"

import type { Confidentiality, Integrity, Platform, Principal } from "../../shared/model.ts"
import { slashErrorText } from "../../shared/wording.ts"
import type { Ctx } from "../context.ts"
import { newId, nowIso } from "../crypto.ts"
import type { SessionRow, UserRow, WorkspaceRow } from "../db/rows.ts"
import { prepareSkills, startTurn, type Prepared } from "../engine/skills.ts"
import { ApiError, conflict, invalid, notFound } from "../errors.ts"
import { cached, discord, discordBotId, github, githubAppSlug, slack } from "../platforms.ts"
import { recordAccess } from "./access.ts"
import { activeMemberIds, eligible, getUser, getWorkspace, principalsExist, requireSysAdmin } from "./acl.ts"
import { admitWorkspaceVm } from "./disk.ts"
import { getIntegration, integrationConfig, integrationFor, type IntegrationRow } from "./integrations.ts"
import { sessionUrl } from "./notify.ts"
import { deterministicPi, piScan } from "./pi.ts"
import { revalidate } from "./revalidate.ts"
import { appendEvent, createSession, forgetResultsOfOthers, isTerminal, queueTurn } from "./sessions.ts"
import { discordSnowflake } from "./sync.ts"
import { nameSession } from "./titles.ts"
import { capReached, spendBlocked } from "./usage.ts"

export type TriggerMode = "mention" | "dm" | "all"
export type TriggerRow = {
  id: string
  name: string
  integration_id: string
  platform: Platform
  external_channel_id: string
  confidentiality: Confidentiality
  integrity: Integrity
  trigger_mode: TriggerMode
  workspace_id: string | null
  created: string
}
export type TriggerInput = {
  name: string
  integrationId: string
  externalChannelId: string
  confidentiality: Confidentiality
  integrity: Integrity
  triggerMode: TriggerMode
  acl: Principal[]
  workspaceId: string | null
}

const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/
const DM_CHANNEL = "dm"
const CHANNEL_ID: Record<Platform, { pattern: RegExp; hint: string }> = {
  slack: { pattern: /^[A-Z0-9]+$/, hint: "Slack channel IDs look like C0123ABCD." },
  discord: { pattern: /^\d+$/, hint: "Discord channel IDs are numbers." },
  github: { pattern: /^[\w.-]+\/[\w.-]+$/, hint: "Use the form owner/repository." },
}
const MAX_SEEN = 2000
const GITHUB_REPLAY_WINDOW_MS = 24 * 3600 * 1000

export const getTrigger = (ctx: Ctx, id: string) => ctx.db.get<TriggerRow>("SELECT * FROM trigger_channels WHERE id = ?", id)

function save(ctx: Ctx, actor: UserRow, id: string | null, input: TriggerInput): string {
  return ctx.db.tx(() => {
    requireSysAdmin(ctx, actor)
    if (id && !getTrigger(ctx, id)) throw notFound("Chat trigger")
    const name = input.name.trim()
    if (!NAME.test(name)) throw invalid("Names use letters, digits, ., - and _ (up to 64 characters).")
    if (ctx.db.get("SELECT 1 FROM trigger_channels WHERE name = ? AND id != ?", name, id ?? ""))
      throw conflict(`A chat trigger named "${name}" already exists.`)
    const integration = getIntegration(ctx, input.integrationId)
    if (!integration) throw invalid("Choose an integration.")
    const { platform } = integration
    if (input.triggerMode === "dm" && platform === "github") throw invalid("GitHub has no direct messages. Use mentions or all comments.")
    const channel = input.triggerMode === "dm" ? DM_CHANNEL : input.externalChannelId.trim()
    if (input.triggerMode !== "dm" && !CHANNEL_ID[platform].pattern.test(channel)) throw invalid(CHANNEL_ID[platform].hint)
    if (ctx.db.get("SELECT 1 FROM trigger_channels WHERE platform = ? AND external_channel_id = ? COLLATE NOCASE AND id != ?", platform, channel, id ?? "")) {
      throw conflict(input.triggerMode === "dm" ? "Direct messages on this platform already have a chat trigger." : "That channel already has a chat trigger.")
    }
    const acl = input.confidentiality === "PUBLIC" ? [] : [...new Map(input.acl.map((p) => [`${p.kind}:${p.id}`, p])).values()]
    if (input.confidentiality === "PRIVATE" && !acl.length) throw invalid("Choose who can read this channel.")
    if (!principalsExist(ctx, acl)) throw invalid("Someone on the access list no longer exists.")

    const row = id ?? newId("trg")
    ctx.db.run(
      `INSERT INTO trigger_channels (id, name, integration_id, platform, external_channel_id, confidentiality, integrity, trigger_mode, workspace_id, created)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET name = excluded.name, integration_id = excluded.integration_id, platform = excluded.platform, external_channel_id = excluded.external_channel_id,
         confidentiality = excluded.confidentiality, integrity = excluded.integrity, trigger_mode = excluded.trigger_mode, workspace_id = excluded.workspace_id`,
      row,
      name,
      integration.id,
      platform,
      channel,
      input.confidentiality,
      input.integrity,
      input.triggerMode,
      input.workspaceId,
      nowIso(),
    )
    ctx.db.run("DELETE FROM resource_acls WHERE resource_kind = 'trigger_channel' AND resource_id = ?", row)
    for (const p of acl)
      ctx.db.run("INSERT INTO resource_acls (resource_kind, resource_id, principal_kind, principal_id) VALUES ('trigger_channel', ?, ?, ?)", row, p.kind, p.id)
    if (input.workspaceId) {
      const w = getWorkspace(ctx, input.workspaceId)
      if (!w) throw invalid("That workspace no longer exists.")
      if (!eligible(ctx, w, "trigger_channel", getTrigger(ctx, row)!))
        throw conflict(`Not every member of "${w.name}" is allowed to read this channel, so it can't start sessions there.`)
    }
    revalidate(ctx)
    return row
  })
}

export const createTrigger = (ctx: Ctx, actor: UserRow, input: TriggerInput) => save(ctx, actor, null, input)
export const updateTrigger = (ctx: Ctx, actor: UserRow, id: string, input: TriggerInput) => void save(ctx, actor, id, input)

export function deleteTrigger(ctx: Ctx, actor: UserRow, id: string): void {
  ctx.db.tx(() => {
    requireSysAdmin(ctx, actor)
    if (!ctx.db.run("DELETE FROM trigger_channels WHERE id = ?", id).changes) throw notFound("Chat trigger")
    ctx.db.run("DELETE FROM resource_acls WHERE resource_kind = 'trigger_channel' AND resource_id = ?", id)
    revalidate(ctx)
  })
}

export type Inbound = {
  platform: Platform
  channel: string
  dm: boolean
  thread: string
  messageId: string
  externalUserId: string
  text: string
  title?: string
  mentionsBot: boolean
}
export type Outcome = { trigger: TriggerRow; sessionId: string; action: "started" | "appended" | "busy"; url: string }

type Route = { trigger: TriggerRow; w: WorkspaceRow; user: UserRow; session: SessionRow | undefined }

const threadRef = (inbound: Inbound) => (inbound.dm ? inbound.thread : `${inbound.channel}#${inbound.thread}`)

function route(ctx: Ctx, inbound: Inbound): Route | null {
  const trigger = inbound.dm
    ? ctx.db.get<TriggerRow>("SELECT * FROM trigger_channels WHERE platform = ? AND trigger_mode = 'dm'", inbound.platform)
    : ctx.db.get<TriggerRow>(
        "SELECT * FROM trigger_channels WHERE platform = ? AND external_channel_id = ? COLLATE NOCASE AND trigger_mode != 'dm'",
        inbound.platform,
        inbound.channel,
      )
  const w = trigger?.workspace_id ? getWorkspace(ctx, trigger.workspace_id) : undefined
  if (!trigger || !w || ctx.runtime.deletingWorkspaces.has(w.id) || !eligible(ctx, w, "trigger_channel", trigger)) return null
  const mapped = ctx.db.get<{ user_id: string }>(
    "SELECT user_id FROM user_external_ids WHERE platform = ? AND external_id = ?",
    inbound.platform,
    inbound.externalUserId,
  )
  const user = getUser(ctx, mapped?.user_id)
  if (!user || !activeMemberIds(ctx, w).includes(user.id)) return null
  const session = ctx.db.get<SessionRow>(
    "SELECT * FROM sessions WHERE trigger_channel_id = ? AND trigger_thread_ref = ? AND workspace_id = ? ORDER BY created DESC, rowid DESC LIMIT 1",
    trigger.id,
    threadRef(inbound),
    w.id,
  )
  const live = session && !isTerminal(session.status) ? session : undefined
  if (!live && trigger.trigger_mode === "mention" && !inbound.mentionsBot) return null
  return { trigger, w, user, session: live }
}

function firstSight(ctx: Ctx, inbound: Inbound): boolean {
  const key = `${inbound.platform}:${inbound.channel}:${inbound.messageId}`
  const seen = ctx.runtime.seenMessages
  if (seen.has(key)) return false
  seen.add(key)
  if (seen.size > MAX_SEEN) seen.delete(seen.values().next().value!)
  return true
}

const steerable = (ctx: Ctx, session: SessionRow, trigger: TriggerRow, userId: string) =>
  session.status === "waiting" &&
  (session.mode === "plan" || trigger.integrity === "CLEAN") &&
  !capReached(ctx, session) &&
  (session.current_actor_user_id === userId || !ctx.runtime.activeSubagents(session.id, true))

export async function handleInbound(ctx: Ctx, inbound: Inbound): Promise<Outcome | null> {
  const first = inbound.text.trim() ? route(ctx, inbound) : null
  if (!first || !firstSight(ctx, inbound)) return null
  if (!first.session && first.w.config_invalid) return null
  const admitted = await admitWorkspaceVm(ctx, first.w).then(
    () => true,
    () => false,
  )
  if (!admitted) return null
  if (first.session && !steerable(ctx, first.session, first.trigger, first.user.id)) {
    return { trigger: first.trigger, sessionId: first.session.id, action: "busy", url: sessionUrl(ctx, first.w.id, first.session.id) }
  }
  const source = `chat trigger ${first.trigger.name}`
  const clean = first.trigger.integrity === "CLEAN"
  const scan = clean
    ? { flagged: deterministicPi(inbound.text), usd: 0 }
    : await piScan(ctx, { workspaceId: first.w.id, sessionId: first.session?.id, source, text: inbound.text })
  let prepared: Prepared | null = null
  let slashError: string | null = null
  try {
    prepared = await prepareSkills(ctx, first.w, {
      session: first.session ?? null,
      cwd: first.session?.cwd ?? "",
      actor: first.user.id,
      text: inbound.text,
      mentions: true,
      noSkills: !clean || scan.flagged,
    })
  } catch (error) {
    if (!(error instanceof ApiError)) throw error
    slashError = error.message
  }

  return ctx.db.tx(() => {
    const routed = route(ctx, inbound)
    if (!routed) return null
    const { trigger, w, user } = routed
    const flagged = scan.flagged || (clean && trigger.integrity === "TAINTED")
    const skills = flagged && prepared?.invocations.length ? { ...prepared, invocations: [] } : prepared
    const skillError = flagged ? null : slashError
    let { session } = routed
    let action: Outcome["action"] = "busy"
    if (!session) {
      if (w.config_invalid || spendBlocked(ctx, w.id)) return null
      const request = inbound.text.replace(/<[@!][^>\s]*>\s*/g, "").trim() || inbound.text
      session = createSession(ctx, {
        workspace: w,
        actor: user,
        entryMode: "plan",
        title: inbound.title ?? request,
        trigger: { channelId: trigger.id, threadRef: threadRef(inbound) },
        ...(skillError ? { status: "waiting" as const } : {}),
      })
      const started = session.id
      if (!flagged && !inbound.title) ctx.db.after(() => void nameSession(ctx, started, request))
      if (scan.usd && !first.session) ctx.db.run("UPDATE sessions SET usage_usd = usage_usd + ? WHERE id = ?", scan.usd, session.id)
      action = "started"
    } else if (steerable(ctx, session, trigger, user.id)) {
      if (!skillError) {
        forgetResultsOfOthers(ctx, session.id, user.id)
        queueTurn(ctx, session.id, user.id)
      }
      action = "appended"
    }
    if (action !== "busy") {
      recordAccess(ctx, session.id, {
        kind: "trigger_channel",
        ref: trigger.id,
        confidentiality: trigger.confidentiality,
        integrity: trigger.integrity,
        piFlagged: flagged,
      })
      const target = session
      startTurn(ctx, target.id, w, skills, () =>
        appendEvent(ctx, target, "trigger_msg", {
          text: inbound.text,
          sourceChannelId: trigger.id,
          confidentiality: trigger.confidentiality,
          integrity: trigger.integrity,
          userId: user.id,
          piFlagged: flagged,
        }),
      )
      if (skillError) appendEvent(ctx, target, "system_notice", { text: slashErrorText(skillError) })
    }
    return { trigger, sessionId: session.id, action, url: sessionUrl(ctx, w.id, session.id) }
  })
}

function aliasThread(ctx: Ctx, messageId: string, thread: string): void {
  const aliases = ctx.runtime.threadAliases
  aliases.set(messageId, thread)
  if (aliases.size > MAX_SEEN) aliases.delete(aliases.keys().next().value!)
}

async function reply(ctx: Ctx, integration: IntegrationRow, inbound: Inbound, url: string): Promise<void> {
  if (inbound.platform === "slack") {
    await slack(ctx, integration, "chat.postMessage", {
      body: { channel: inbound.channel, text: url, unfurl_links: false, ...(inbound.dm ? {} : { thread_ts: inbound.thread }) },
    })
  } else if (inbound.platform === "discord") {
    const posted = await discord<{ id: string }>(ctx, integration, `/channels/${inbound.channel}/messages`, {
      body: { content: url, message_reference: { message_id: inbound.messageId, fail_if_not_exists: false }, allowed_mentions: { parse: [] } },
    })
    aliasThread(ctx, posted.id, inbound.thread)
  } else {
    await github(ctx, integration, inbound.channel, `/issues/${inbound.thread}/comments`, { body: { body: url } })
  }
}

export async function deliver(ctx: Ctx, integration: IntegrationRow, inbound: Inbound): Promise<Outcome | null> {
  const outcome = await handleInbound(ctx, inbound)
  if (outcome)
    await reply(ctx, integration, inbound, outcome.url).catch((error: Error) =>
      console.error(`hortusd: could not post the session link for chat trigger ${outcome.trigger.name}: ${error.message}`),
    )
  return outcome
}

const IGNORED = { status: 200 as const, body: { ok: true } }

function parse<T>(schema: z.ZodType<T>, raw: string): T | undefined {
  try {
    return schema.parse(JSON.parse(raw))
  } catch {
    return undefined
  }
}

function signed(secret: string | undefined, payload: string, signature: string | undefined, prefix: string): boolean {
  if (!secret || !signature) return false
  const digest = (value: string) => createHash("sha256").update(value).digest()
  return timingSafeEqual(digest(`${prefix}${createHmac("sha256", secret).update(payload).digest("hex")}`), digest(signature))
}

const slackEnvelope = z.object({
  type: z.string(),
  challenge: z.string().nullish(),
  team_id: z.string().nullish(),
  event: z
    .object({
      type: z.string(),
      subtype: z.string().nullish(),
      bot_id: z.string().nullish(),
      user: z.string().nullish(),
      text: z.string().nullish(),
      ts: z.string(),
      thread_ts: z.string().nullish(),
      channel: z.string(),
      channel_type: z.string().nullish(),
    })
    .optional(),
  authorizations: z.array(z.object({ user_id: z.string() })).nullish(),
})

export function slackWebhook(
  ctx: Ctx,
  raw: string,
  headers: { timestamp?: string; signature?: string },
): { status: 200 | 401; body: object; work?: Promise<unknown> } {
  const integration = integrationFor(ctx, "slack")
  const config = integration && integrationConfig(ctx, integration)
  const fresh = Math.abs(Date.now() / 1000 - Number(headers.timestamp)) <= 300
  if (!integration || !fresh || !signed(config!.signing_secret, `v0:${headers.timestamp}:${raw}`, headers.signature, "v0="))
    return { status: 401, body: { error: "invalid_signature" } }
  const envelope = parse(slackEnvelope, raw)
  if (!envelope) return IGNORED
  if (envelope.type === "url_verification") return { status: 200, body: { challenge: envelope.challenge } }
  const event = envelope.event
  const usable =
    envelope.type === "event_callback" &&
    (event?.type === "message" || event?.type === "app_mention") &&
    !event.bot_id &&
    event.user &&
    (!event.subtype || event.subtype === "file_share" || event.subtype === "thread_broadcast")
  if (!event || !usable || (config!.team_id && envelope.team_id !== config!.team_id)) return IGNORED
  const dm = event.channel_type === "im"
  const bot = envelope.authorizations?.[0]?.user_id
  const inbound: Inbound = {
    platform: "slack",
    channel: event.channel,
    dm,
    thread: dm ? `dm:${event.channel}` : (event.thread_ts ?? event.ts),
    messageId: event.ts,
    externalUserId: event.user!,
    text: event.text ?? "",
    mentionsBot: event.type === "app_mention" || (!!bot && (event.text ?? "").includes(`<@${bot}>`)),
  }
  return { status: 200, body: { ok: true }, work: deliver(ctx, integration, inbound) }
}

const githubSource = z.object({ body: z.string().nullish(), user: z.object({ id: z.number(), type: z.string() }), created_at: z.string().nullish() })
const githubIssue = githubSource.extend({ number: z.number(), title: z.string().nullish() })
const githubPayload = z.object({
  action: z.string().optional(),
  repository: z.object({ full_name: z.string() }).optional(),
  issue: githubIssue.optional(),
  pull_request: githubIssue.optional(),
  comment: githubSource.extend({ id: z.number() }).optional(),
})

const mentioned = (text: string, slug: string) => new RegExp(`(?<![\\w-])@${slug.replace(/[^\w-]/g, "\\$&")}(?![\\w-])`, "i").test(text)

function firstDelivery(ctx: Ctx, signature: string, created: number): boolean {
  const now = Date.now()
  if (!(now - created < GITHUB_REPLAY_WINDOW_MS)) return false
  return ctx.db.tx(() => {
    ctx.db.run("DELETE FROM github_deliveries WHERE expires <= ?", now)
    return ctx.db.run("INSERT OR IGNORE INTO github_deliveries (signature, expires) VALUES (?, ?)", signature, created + GITHUB_REPLAY_WINDOW_MS).changes > 0
  })
}

export function githubWebhook(
  ctx: Ctx,
  raw: string,
  headers: { event?: string; signature?: string },
): { status: 200 | 401; body: object; work?: Promise<unknown> } {
  const integration = integrationFor(ctx, "github")
  if (!integration || !signed(integrationConfig(ctx, integration).webhook_secret, raw, headers.signature, "sha256="))
    return { status: 401, body: { error: "invalid_signature" } }
  const payload = parse(githubPayload, raw)
  const issue = payload?.issue ?? payload?.pull_request
  const opened = payload?.action === "opened" && (headers.event === "issues" || headers.event === "pull_request")
  const source = headers.event === "issue_comment" && payload?.action === "created" ? payload.comment : opened ? issue : undefined
  if (!payload || !source || !issue || !payload.repository || source.user.type === "Bot") return IGNORED
  if (!firstDelivery(ctx, headers.signature!, Date.parse(source.created_at ?? ""))) return IGNORED
  const { repository } = payload
  const text = source === issue ? `${issue.title ?? ""}\n\n${issue.body ?? ""}`.trim() : (source.body ?? "")
  const slug = githubAppSlug(ctx, integration).catch((error: Error) => {
    console.error(`hortusd: could not look up the GitHub App's name, so mentions are not recognised in this delivery: ${error.message}`)
    return null
  })
  const work = slug.then(async (slug) => {
    const outcome = await deliver(ctx, integration, {
      platform: "github",
      channel: repository.full_name,
      dm: false,
      thread: String(issue.number),
      messageId: payload.comment ? String(payload.comment.id) : `issue-${issue.number}`,
      externalUserId: String(source.user.id),
      text,
      title: opened ? issue.title?.trim() || undefined : undefined,
      mentionsBot: slug !== null && mentioned(text, slug),
    })
    if (slug === null && !outcome) ctx.db.run("DELETE FROM github_deliveries WHERE signature = ?", headers.signature!)
    return outcome
  })
  return { status: 200, body: { ok: true }, work }
}

type DiscordMessage = {
  id: string
  content: string
  author: { id: string; bot?: boolean }
  mentions?: { id: string }[]
  message_reference?: { message_id?: string }
}

async function pollDiscordChannel(ctx: Ctx, integration: IntegrationRow, channel: string, dm: boolean): Promise<void> {
  const cursors = ctx.runtime.triggerCursors
  const after = cursors.get(channel)
  if (after === undefined) {
    cursors.set(channel, discordSnowflake(Date.now()))
    return
  }
  const messages = await discord<DiscordMessage[]>(ctx, integration, `/channels/${channel}/messages`, { query: { after, limit: 100 } })
  messages.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1))
  const bot = messages.length ? await discordBotId(ctx, integration) : ""
  for (const message of messages) {
    cursors.set(channel, message.id)
    if (message.author.bot) continue
    const parent = dm ? undefined : message.message_reference?.message_id
    const thread = dm ? `dm:${channel}` : parent ? (ctx.runtime.threadAliases.get(parent) ?? parent) : message.id
    if (parent) aliasThread(ctx, message.id, thread)
    await deliver(ctx, integration, {
      platform: "discord",
      channel,
      dm,
      thread,
      messageId: message.id,
      externalUserId: message.author.id,
      text: message.content,
      mentionsBot: !!message.mentions?.some((user) => user.id === bot),
    })
  }
}

export async function pollDiscord(ctx: Ctx): Promise<void> {
  const integration = integrationFor(ctx, "discord")
  const cursors = ctx.runtime.triggerCursors
  const polled = new Set<string>()
  if (!integration) return cursors.clear()
  for (const trigger of ctx.db.all<TriggerRow>("SELECT * FROM trigger_channels WHERE platform = 'discord' AND workspace_id IS NOT NULL")) {
    const w = getWorkspace(ctx, trigger.workspace_id!)
    if (!w) continue
    const channels: string[] = []
    if (trigger.trigger_mode === "dm") {
      const members = activeMemberIds(ctx, w)
      for (const { user_id, external_id } of ctx.db.all<{ user_id: string; external_id: string }>(
        "SELECT user_id, external_id FROM user_external_ids WHERE platform = 'discord'",
      )) {
        if (!members.includes(user_id)) continue
        const open = () =>
          discord<{ id: string }>(ctx, integration, "/users/@me/channels", { body: { recipient_id: external_id } }).then((channel) => channel.id)
        await cached(ctx, integration, `dm:${external_id}`, open).then(
          (id) => channels.push(id),
          (error: Error) => console.error(`hortusd: ${error.message}`),
        )
      }
    } else {
      channels.push(trigger.external_channel_id)
    }
    for (const channel of channels) {
      polled.add(channel)
      await pollDiscordChannel(ctx, integration, channel, trigger.trigger_mode === "dm").catch((error: Error) =>
        console.error(`hortusd: polling chat trigger ${trigger.name} failed: ${error.message}`),
      )
    }
  }
  for (const channel of [...cursors.keys()]) if (!polled.has(channel)) cursors.delete(channel)
}
