import type { Integration, Platform } from "../../shared/model.ts"
import type { Ctx } from "../context.ts"
import { newId, nowIso, openJson, sealJson } from "../crypto.ts"
import type { UserRow } from "../db/rows.ts"
import { conflict, invalid, notFound } from "../errors.ts"
import { requireSysAdmin } from "./acl.ts"
import { discardDocuments } from "./data-sources.ts"

export type IntegrationRow = { id: string; name: string; platform: Platform; encrypted_config: Buffer; created: string; updated: string }
export type IntegrationConfig = Record<string, string>
export type IntegrationInput = { name: string; config: Record<string, string | null> }

type Field = { key: string; secret?: boolean; required?: boolean }

export const INTEGRATION_FIELDS: Record<Platform, Field[]> = {
  slack: [{ key: "bot_token", secret: true, required: true }, { key: "signing_secret", secret: true, required: true }, { key: "team_id" }, { key: "api_base" }],
  discord: [{ key: "bot_token", secret: true, required: true }, { key: "application_id" }, { key: "public_key" }, { key: "api_base" }],
  github: [
    { key: "app_id", required: true },
    { key: "private_key", secret: true, required: true },
    { key: "webhook_secret", secret: true },
    { key: "api_base" },
  ],
}
const label = (field: Field) => field.key.replaceAll("_", " ")
const PLATFORM_LABEL: Record<Platform, string> = { slack: "Slack", discord: "Discord", github: "GitHub" }

export function getIntegration(ctx: Ctx, id: string | null | undefined): IntegrationRow | undefined {
  return id ? ctx.db.get<IntegrationRow>("SELECT * FROM integrations WHERE id = ?", id) : undefined
}

export const integrationFor = (ctx: Ctx, platform: Platform) => ctx.db.get<IntegrationRow>("SELECT * FROM integrations WHERE platform = ?", platform)
export const integrationConfig = (ctx: Ctx, row: IntegrationRow) => openJson<IntegrationConfig>(ctx.key, row.encrypted_config)

export function integrationView(ctx: Ctx, row: IntegrationRow, includeConfig: boolean): Integration {
  const stored = includeConfig ? integrationConfig(ctx, row) : {}
  const config = Object.fromEntries(INTEGRATION_FIELDS[row.platform].filter((f) => f.key in stored).map((f) => [f.key, f.secret ? null : stored[f.key]!]))
  return { id: row.id, name: row.name, platform: row.platform, config, created: row.created, updated: row.updated }
}

function mergeConfig(platform: Platform, input: Record<string, string | null>, previous: IntegrationConfig): IntegrationConfig {
  const config: IntegrationConfig = {}
  const kept: Field[] = []
  for (const field of INTEGRATION_FIELDS[platform]) {
    const entered = (input[field.key] ?? "").trim()
    const value = entered || (field.secret ? previous[field.key] : undefined)
    if (value) config[field.key] = value
    else if (field.required) throw invalid(`Enter the ${label(field)}.`)
    if (field.secret && value && !entered) kept.push(field)
  }
  if (config.api_base && !/^https?:\/\/\S+$/.test(config.api_base)) throw invalid("The API base must be an http(s) URL.")
  if (kept.length && config.api_base !== previous.api_base) throw invalid(`Re-enter the ${label(kept[0]!)}: the API base now points at a different server.`)
  return config
}

function assertName(ctx: Ctx, name: string, exceptId = ""): string {
  const clean = name.trim()
  if (!clean || clean.length > 64) throw invalid("Give the integration a name (up to 64 characters).")
  if (ctx.db.get("SELECT 1 FROM integrations WHERE name = ? AND id != ?", clean, exceptId)) throw conflict(`An integration named "${clean}" already exists.`)
  return clean
}

export function createIntegration(ctx: Ctx, actor: UserRow, input: IntegrationInput & { platform: Platform }): string {
  return ctx.db.tx(() => {
    requireSysAdmin(ctx, actor)
    if (integrationFor(ctx, input.platform)) throw conflict(`${PLATFORM_LABEL[input.platform]} is already connected. Edit the existing integration instead.`)
    const id = newId("int")
    const now = nowIso()
    ctx.db.run(
      "INSERT INTO integrations (id, name, platform, encrypted_config, created, updated) VALUES (?, ?, ?, ?, ?, ?)",
      id,
      assertName(ctx, input.name),
      input.platform,
      sealJson(ctx.key, mergeConfig(input.platform, input.config, {})),
      now,
      now,
    )
    return id
  })
}

export function updateIntegration(ctx: Ctx, actor: UserRow, id: string, input: IntegrationInput): void {
  ctx.db.tx(() => {
    requireSysAdmin(ctx, actor)
    const row = getIntegration(ctx, id)
    if (!row) throw notFound("Integration")
    const previous = integrationConfig(ctx, row)
    const config = mergeConfig(row.platform, input.config, previous)
    ctx.db.run(
      "UPDATE integrations SET name = ?, encrypted_config = ?, updated = ? WHERE id = ?",
      assertName(ctx, input.name, id),
      sealJson(ctx.key, config),
      nowIso(),
      id,
    )
    if (config.api_base !== previous.api_base) {
      for (const dataSource of ctx.db.all<{ id: string }>("SELECT id FROM data_sources WHERE integration_id = ?", id)) discardDocuments(ctx, dataSource.id)
    }
    ctx.db.after(() => ctx.runtime.forgetPlatform(id))
  })
}

export function deleteIntegration(ctx: Ctx, actor: UserRow, id: string): void {
  ctx.db.tx(() => {
    requireSysAdmin(ctx, actor)
    if (!getIntegration(ctx, id)) throw notFound("Integration")
    const blockers = [
      ...ctx.db.all<{ name: string }>("SELECT name FROM data_sources WHERE integration_id = ? ORDER BY name", id).map((d) => `data source "${d.name}"`),
      ...ctx.db.all<{ name: string }>("SELECT name FROM trigger_channels WHERE integration_id = ? ORDER BY name", id).map((t) => `chat trigger "${t.name}"`),
    ]
    if (blockers.length) throw conflict(`This integration is still used by ${blockers.join(", ")}. Delete those first.`, { blockers })
    ctx.db.run("DELETE FROM integrations WHERE id = ?", id)
    ctx.db.after(() => ctx.runtime.forgetPlatform(id))
  })
}
