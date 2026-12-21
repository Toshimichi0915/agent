import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach } from "vitest"

import { configSchema } from "../src/daemon/config.ts"
import { createContext, type Ctx } from "../src/daemon/context.ts"
import { getUser } from "../src/daemon/core/acl.ts"
import { createCredential, createMcpServer } from "../src/daemon/core/resources.ts"
import { createWorkspace } from "../src/daemon/core/workspaces.ts"
import { newId, nowIso } from "../src/daemon/crypto.ts"
import type { ApprovalKind, SessionStatus, UserRow } from "../src/daemon/db/rows.ts"
import type { CacheMode, Mode, Principal, Role, Scope, WebVisibility } from "../src/shared/model.ts"

const homes: string[] = []
const contexts: Ctx[] = []

afterEach(() => {
  const pending: Promise<void>[] = []
  for (const ctx of contexts.splice(0)) {
    for (const turn of ctx.runtime.turns.values()) turn.abort.abort()
    if (ctx.embeddings.hasActiveWorker()) pending.push(ctx.embeddings.stop().finally(() => ctx.db.close()))
    else {
      void ctx.embeddings.stop()
      ctx.db.close()
    }
  }
  const cleanup = () => {
    for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
  }
  if (pending.length) return Promise.all(pending).then(cleanup)
  cleanup()
})

export const NO_AUTHORITY = "https://localhost:1/directory"

export const writeConfig = (home: string, config: object): void =>
  writeFileSync(join(home, "hortusd.json"), JSON.stringify({ ...config, relay: { acme: { directory_url: NO_AUTHORITY } } }))

export function testContext(): Ctx {
  const home = mkdtempSync(join(tmpdir(), "hortus-test-"))
  homes.push(home)
  writeConfig(home, configSchema.parse({}))
  const ctx = createContext(home)
  ctx.modelCatalogUrl = ""
  ctx.config.data_source_search.embedding.auto_download = false
  contexts.push(ctx)
  return ctx
}

export function addUser(ctx: Ctx, username: string, role: Role = "member"): UserRow {
  const id = newId("u")
  ctx.db.run("INSERT INTO users (id, username, role, created) VALUES (?, ?, ?, ?)", id, username, role, nowIso())
  return getUser(ctx, id)!
}

export function addGroup(ctx: Ctx, name: string, members: { user: UserRow; admin?: boolean }[]): string {
  const id = newId("g")
  ctx.db.run("INSERT INTO groups (id, name, created) VALUES (?, ?, ?)", id, name, nowIso())
  for (const m of members) ctx.db.run("INSERT INTO group_members (group_id, user_id, is_admin) VALUES (?, ?, ?)", id, m.user.id, m.admin ? 1 : 0)
  return id
}

export type World = ReturnType<typeof world>

export function world(ctx: Ctx = testContext()) {
  const root = addUser(ctx, "root", "system_admin")
  const alice = addUser(ctx, "alice")
  const bob = addUser(ctx, "bob")
  const carol = addUser(ctx, "carol")
  const team = addGroup(ctx, "team", [{ user: alice, admin: true }, { user: bob }])
  const teamWs = createWorkspace(ctx, root, { name: "team-ws", ownerKind: "group", ownerId: team })
  const aliceWs = createWorkspace(ctx, alice, { name: "alice-ws", ownerKind: "user", ownerId: alice.id })
  return { ctx, root, alice, bob, carol, team, teamWs, aliceWs }
}

export function envCredential(ctx: Ctx, actor: UserRow, scope: Scope, name: string, keys: string[] = ["TOKEN"], acl: Principal[] = []): string {
  return createCredential(ctx, actor, {
    scope,
    kind: "env",
    name,
    description: "",
    confidentiality: "PRIVATE",
    acl,
    targetDomains: [],
    env: keys.map((key) => ({ key, value: `${name}-${key}-secret-value`, secret: true })),
  })
}

export function mcpServer(ctx: Ctx, actor: UserRow, scope: Scope, name: string, acl: Principal[] = []): string {
  return createMcpServer(ctx, actor, {
    scope,
    name,
    description: "",
    confidentiality: "PRIVATE",
    acl,
    url: "https://mcp.example.com/mcp",
    headers: [{ name: "Authorization", value: "Bearer super-secret-token", secret: true }],
    integrity: "TAINTED",
  })
}

export function addSession(
  ctx: Ctx,
  workspaceId: string,
  opts: { actor?: UserRow; status?: SessionStatus; mode?: Mode; scheduled?: boolean; credentialIds?: string[]; mcpServerIds?: string[] } = {},
): string {
  const id = newId("s")
  const now = nowIso()
  const mode = opts.mode ?? "plan"
  ctx.db.run(
    `INSERT INTO sessions (id, workspace_id, initiator_user_id, current_actor_user_id, is_scheduled, schedule_prompt, entry_mode, mode, status, title,
       approved_credential_ids, approved_mcp_server_ids, created, updated)
     VALUES (?, ?, ?, ?, ?, ?, 'plan', ?, ?, 'test session', ?, ?, ?, ?)`,
    id,
    workspaceId,
    opts.scheduled ? null : (opts.actor?.id ?? null),
    opts.scheduled ? null : (opts.actor?.id ?? null),
    opts.scheduled ? 1 : 0,
    opts.scheduled ? "nightly task" : null,
    mode,
    opts.status ?? "running",
    JSON.stringify(opts.credentialIds ?? []),
    JSON.stringify(opts.mcpServerIds ?? []),
    now,
    now,
  )
  return id
}

export function addApproval(ctx: Ctx, sessionId: string, kind: ApprovalKind, payload: object, requestedBy?: UserRow): string {
  const id = newId("a")
  ctx.db.run(
    "INSERT INTO approvals (id, kind, session_id, requested_by_user_id, payload, status, created) VALUES (?, ?, ?, ?, ?, 'pending', ?)",
    id,
    kind,
    sessionId,
    requestedBy?.id ?? null,
    JSON.stringify(payload),
    nowIso(),
  )
  ctx.db.run("UPDATE sessions SET status = 'awaiting_approval' WHERE id = ?", sessionId)
  return id
}

type WebSiteFields = { id?: string; name?: string; subdomain?: string; visibility?: WebVisibility; cacheMode?: CacheMode; enabled?: boolean; created?: string }

export function addWebSite(ctx: Ctx, workspaceId: string, fields: WebSiteFields = {}): string {
  const id = fields.id ?? newId("site")
  const name = fields.name ?? fields.subdomain ?? id
  const now = nowIso()
  ctx.db.tx(() =>
    ctx.db.run(
      `INSERT INTO workspace_web_sites (id, workspace_id, name, subdomain, command, port, visibility, cache_mode, enabled, created, updated)
       VALUES (?, ?, ?, ?, 'serve', 5000 + (SELECT COUNT(*) FROM workspace_web_sites), ?, ?, ?, ?, ?)`,
      id,
      workspaceId,
      name,
      fields.subdomain ?? id.toLowerCase().replaceAll("_", "-"),
      fields.visibility ?? "private",
      fields.cacheMode ?? "static_assets",
      fields.enabled === false ? 0 : 1,
      fields.created ?? now,
      now,
    ),
  )
  return id
}

export const sessionOf = (ctx: Ctx, id: string) =>
  ctx.db.get<{ status: string; error: string | null; classifier_consecutive_denies: number }>("SELECT * FROM sessions WHERE id = ?", id)!
export const approvalOf = (ctx: Ctx, id: string) => ctx.db.get<{ status: string }>("SELECT status FROM approvals WHERE id = ?", id)!
export const workspaceOf = (ctx: Ctx, id: string) =>
  ctx.db.get<{ config_invalid: number; config_invalid_reason: string | null }>("SELECT * FROM workspaces WHERE id = ?", id)!
export const notificationsOf = (ctx: Ctx, userId: string) =>
  ctx.db.all<{ event_type: string; workspace_id: string }>("SELECT event_type, workspace_id FROM notifications WHERE user_id = ?", userId)
