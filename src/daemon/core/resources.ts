import type { Confidentiality, EnvEntry, HeaderEntry, Integrity, Principal, ResourceKind, Scope, StorageDomain } from "../../shared/model.ts"
import type { Ctx } from "../context.ts"
import { newId, nowIso, openJson, sealJson } from "../crypto.ts"
import { json } from "../db/index.ts"
import type { ApprovalRow, CredentialRow, McpServerRow, UserRow } from "../db/rows.ts"
import { ApiError, conflict, forbidden, invalid, notFound } from "../errors.ts"
import { checkServicesAccept } from "../services/credentials.ts"
import {
  aclPrincipals,
  administeredWorkspace,
  getLabeled,
  ineligibility,
  principalsExist,
  RESOURCE_TABLES,
  scopedWriteRefusal,
  scopeTargetExists,
  type ScopedState,
} from "./acl.ts"
import { revalidate } from "./revalidate.ts"
import { NON_TERMINAL_SQL } from "./sessions.ts"

type ScopedKind = "credential" | "mcp_server"
type StoredEnv = { key: string; value: string; secret: boolean }
type StoredHeader = { name: string; value: string; secret: boolean }
export type StorageState = {
  cookies: { name: string; value: string; domain: string; path: string; httpOnly?: boolean; [k: string]: unknown }[]
  origins: { origin: string; localStorage: { name: string; value: string }[] }[]
}

const NAME = /^[a-zA-Z0-9_-]+$/
const ENV_KEY = /^[A-Za-z_][A-Za-z0-9_]*$/
const LABEL = { credential: "credential", mcp_server: "connector" } as const

type ScopedInput = { name: string; description: string; confidentiality: Confidentiality; acl: Principal[] }
export type CredentialInput = ScopedInput & { targetDomains: string[]; env?: EnvEntry[]; storageState?: StorageState }
export type McpServerInput = ScopedInput & { url: string; headers: HeaderEntry[]; integrity: Integrity }

function resolveAcl(scope: Scope, input: ScopedInput): Principal[] {
  if (input.confidentiality === "PUBLIC") return []
  if (scope.startsWith("user:")) return [{ kind: "user", id: scope.slice(5) }]
  const acl = [...new Map(input.acl.map((p) => [`${p.kind}:${p.id}`, p])).values()]
  if (acl.length) return acl
  if (scope.startsWith("group:")) return [{ kind: "group", id: scope.slice(6) }]
  throw invalid("Choose who can use this.")
}

function assertScopedWrite(ctx: Ctx, actor: UserRow, state: ScopedState): void {
  const refusal = scopedWriteRefusal(ctx, actor, state)
  if (refusal) throw forbidden(refusal)
}

function assertWritable(ctx: Ctx, actor: UserRow, state: ScopedState): void {
  if (!scopeTargetExists(ctx, state.scope) || !principalsExist(ctx, state.acl))
    throw new ApiError(400, "stale_target", "That owner, or a group or person in the access list, does not exist.")
  assertScopedWrite(ctx, actor, state)
}

function assertName(ctx: Ctx, kind: ScopedKind, scope: Scope, name: string, exceptId = ""): void {
  if (!NAME.test(name) || name.length > 64) throw invalid("Names use letters, digits, - and _ (up to 64 characters).")
  if (kind === "mcp_server" && name.includes("__")) throw invalid("Connector names can't contain two underscores in a row.")
  if (ctx.db.get(`SELECT 1 FROM ${RESOURCE_TABLES[kind]} WHERE scope = ? AND name = ? AND id != ?`, scope, name, exceptId)) {
    throw conflict(`A ${LABEL[kind]} named "${name}" already exists here.`)
  }
}

function assertNameFreeWhereEnabled(ctx: Ctx, kind: ScopedKind, name: string, where: { workspaceId?: string; resourceId: string }): void {
  const clash = ctx.db.get<{ workspace: string }>(
    `SELECT w.name AS workspace FROM workspace_resources l
     JOIN ${RESOURCE_TABLES[kind]} r ON r.id = l.resource_id
     JOIN workspaces w ON w.id = l.workspace_id
     WHERE l.resource_kind = ? AND l.resource_id != ? AND r.name = ?
       AND l.workspace_id IN (SELECT ? UNION SELECT workspace_id FROM workspace_resources WHERE resource_kind = ? AND resource_id = ?)`,
    kind,
    where.resourceId,
    name,
    where.workspaceId ?? null,
    kind,
    where.resourceId,
  )
  if (clash) throw conflict(`Workspace "${clash.workspace}" already has another ${LABEL[kind]} named "${name}" turned on.`)
}

function writeAcl(ctx: Ctx, kind: ScopedKind, id: string, acl: Principal[]): void {
  ctx.db.run("DELETE FROM resource_acls WHERE resource_kind = ? AND resource_id = ?", kind, id)
  for (const p of acl) {
    ctx.db.run("INSERT INTO resource_acls (resource_kind, resource_id, principal_kind, principal_id) VALUES (?, ?, ?, ?)", kind, id, p.kind, p.id)
  }
}

function existing<T extends { scope: string; confidentiality: Confidentiality }>(ctx: Ctx, kind: ScopedKind, id: string): { row: T; state: ScopedState } {
  const row = ctx.db.get<T>(`SELECT * FROM ${RESOURCE_TABLES[kind]} WHERE id = ?`, id)
  if (!row) throw notFound(kind === "credential" ? "Credential" : "Connector")
  return { row, state: { scope: row.scope as Scope, confidentiality: row.confidentiality, acl: aclPrincipals(ctx, kind, id) } }
}

const DOMAIN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/

export function normalizeDomains(domains: string[]): string[] {
  const normalized = [...new Set(domains.map((d) => d.trim().toLowerCase().replace(/^\./, "")).filter(Boolean))]
  const bad = normalized.find((domain) => !DOMAIN.test(domain))
  if (bad !== undefined) throw invalid(`"${bad}" is not a domain. Enter one such as acme.dev.`)
  return normalized
}

function mergeEnv(entries: EnvEntry[], previous: StoredEnv[]): StoredEnv[] {
  const seen = new Set<string>()
  return entries.map((entry) => {
    if (!ENV_KEY.test(entry.key)) throw invalid(`"${entry.key}" is not a valid variable name.`)
    if (seen.has(entry.key)) throw invalid(`"${entry.key}" is listed twice.`)
    seen.add(entry.key)
    const kept = entry.value === null ? previous.find((p) => p.key === entry.key) : undefined
    const value = entry.value ?? kept?.value
    if (value === undefined) throw invalid(`Enter a value for ${entry.key}.`)
    if (kept?.secret && !entry.secret) throw invalid(`Re-enter the value of ${entry.key} to make it visible.`)
    return { key: entry.key, value, secret: entry.secret }
  })
}

export function credentialEnv(ctx: Ctx, row: Pick<CredentialRow, "kind" | "encrypted_blob">): StoredEnv[] {
  return row.kind === "env" ? openJson<StoredEnv[]>(ctx.key, row.encrypted_blob) : []
}

export function envCollision(
  ctx: Ctx,
  credentialIds: string[],
  override?: { id: string; keys: string[] },
): { key: string; names: [string, string] } | undefined {
  const owner = new Map<string, string>()
  for (const id of [...new Set(credentialIds)].sort()) {
    const row = ctx.db.get<CredentialRow>("SELECT * FROM credentials WHERE id = ?", id)
    if (!row) continue
    const keys = override?.id === id ? override.keys : credentialEnv(ctx, row).map((e) => e.key)
    for (const key of keys) {
      const other = owner.get(key)
      if (other) return { key, names: [other, row.name] }
      owner.set(key, row.name)
    }
  }
  return undefined
}

function mountedSets(ctx: Ctx, credentialId: string): string[][] {
  const includes = (column: string) => `EXISTS (SELECT 1 FROM json_each(${column}) WHERE value = ?)`
  const sets = [
    ...ctx.db.all<{ ids: string }>(`SELECT credential_ids AS ids FROM schedules WHERE enabled = 1 AND ${includes("credential_ids")}`, credentialId),
    ...ctx.db.all<{ ids: string }>(`SELECT check_credential_ids AS ids FROM schedules WHERE enabled = 1 AND ${includes("check_credential_ids")}`, credentialId),
    ...ctx.db.all<{ ids: string }>(`SELECT credential_ids AS ids FROM workspace_web_sites WHERE enabled = 1 AND ${includes("credential_ids")}`, credentialId),
    ...ctx.db.all<{ ids: string }>(`SELECT credential_ids AS ids FROM workspace_services WHERE enabled = 1 AND ${includes("credential_ids")}`, credentialId),
    ...ctx.db.all<{ ids: string }>(
      `SELECT approved_credential_ids AS ids FROM sessions WHERE ${NON_TERMINAL_SQL} AND ${includes("approved_credential_ids")}`,
      credentialId,
    ),
  ].map((r) => json<string[]>(r.ids))
  const pending = ctx.db.all<ApprovalRow & { approved: string }>(
    "SELECT a.*, s.approved_credential_ids AS approved FROM approvals a JOIN sessions s ON s.id = a.session_id WHERE a.status = 'pending'",
  )
  for (const approval of pending) {
    const p = json<{
      credentialIds?: string[]
      credentialId?: string
      schedule?: { credentialIds?: string[]; checkCredentialIds?: string[] }
      site?: { credentialIds?: string[] }
      service?: { credentialIds?: string[] }
    }>(approval.payload)
    const set =
      p.credentialIds ??
      p.schedule?.credentialIds ??
      p.site?.credentialIds ??
      p.service?.credentialIds ??
      (p.credentialId ? [...json<string[]>(approval.approved), p.credentialId] : [])
    for (const candidate of [set, p.schedule?.checkCredentialIds ?? []]) if (candidate.includes(credentialId)) sets.push(candidate)
  }
  return sets
}

function sealCredential(ctx: Ctx, kind: "env" | "storage_state", input: CredentialInput, previous: StoredEnv[]): { blob: Buffer; env: StoredEnv[] } {
  if (kind === "env") {
    const env = mergeEnv(input.env ?? [], previous)
    if (!env.length) throw invalid("Add at least one variable.")
    return { blob: sealJson(ctx.key, env), env }
  }
  if (!input.storageState) throw invalid("A browser sign-in state is required.")
  return { blob: sealJson(ctx.key, input.storageState), env: [] }
}

const MAX_STATE_BYTES = 4 * 1024 * 1024
const inDomains = (host: string, domains: string[]) => domains.some((domain) => host === domain || host.endsWith(`.${domain}`))
const cookieHost = (domain: string) => domain.toLowerCase().replace(/^\./, "")
const originHost = (origin: string) => (URL.canParse(origin) ? new URL(origin).hostname : "")

export function filterStorageState(state: StorageState, targetDomains: string[]): StorageState {
  const domains = normalizeDomains(targetDomains)
  return {
    cookies: state.cookies.filter((cookie) => inDomains(cookieHost(cookie.domain), domains)),
    origins: state.origins.filter((origin) => inDomains(originHost(origin.origin), domains)),
  }
}

export function minimalState(captured: StorageState, targetDomains: string[]): StorageState {
  if (!targetDomains.length) throw invalid("List at least one site the sign-in is for.")
  const state = filterStorageState(captured, targetDomains)
  if (!state.cookies.length && !state.origins.length)
    throw invalid("There is no sign-in data for those domains. Check the domains and that the sign-in was completed.")
  if (Buffer.byteLength(JSON.stringify(state)) > MAX_STATE_BYTES) throw invalid("That sign-in is too large to save. List only the domains you need.")
  return state
}

export function createCredential(ctx: Ctx, actor: UserRow, input: CredentialInput & { scope: Scope; kind: "env" | "storage_state" }): string {
  return ctx.db.tx(() => {
    const acl = resolveAcl(input.scope, input)
    assertWritable(ctx, actor, { scope: input.scope, confidentiality: input.confidentiality, acl })
    assertName(ctx, "credential", input.scope, input.name)
    const id = newId("cred")
    const now = nowIso()
    ctx.db.run(
      `INSERT INTO credentials (id, scope, name, created_by_user_id, kind, description, confidentiality, target_domains, encrypted_blob, created, updated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.scope,
      input.name,
      actor.id,
      input.kind,
      input.description,
      input.confidentiality,
      JSON.stringify(normalizeDomains(input.targetDomains)),
      sealCredential(ctx, input.kind, input, []).blob,
      now,
      now,
    )
    writeAcl(ctx, "credential", id, acl)
    return id
  })
}

export function updateCredential(ctx: Ctx, actor: UserRow, id: string, input: CredentialInput): void {
  ctx.db.tx(() => {
    const { row, state } = existing<CredentialRow>(ctx, "credential", id)
    const acl = resolveAcl(state.scope, input)
    assertWritable(ctx, actor, state)
    assertWritable(ctx, actor, { scope: state.scope, confidentiality: input.confidentiality, acl })
    if (input.name !== row.name) {
      assertName(ctx, "credential", state.scope, input.name, id)
      assertNameFreeWhereEnabled(ctx, "credential", input.name, { resourceId: id })
    }
    if (row.kind === "env" ? input.storageState : input.env)
      throw invalid(row.kind === "env" ? "This credential holds variables, not a browser sign-in." : "This credential holds a browser sign-in, not variables.")
    const keepBlob = row.kind === "storage_state" && !input.storageState
    const targetDomains = row.kind === "storage_state" && !input.targetDomains.length ? json<string[]>(row.target_domains) : input.targetDomains
    const domains = JSON.stringify(normalizeDomains(targetDomains))
    const narrowed =
      keepBlob && domains !== row.target_domains
        ? sealJson(ctx.key, minimalState(openJson<StorageState>(ctx.key, row.encrypted_blob), targetDomains))
        : undefined
    const kept = keepBlob ? { blob: narrowed ?? row.encrypted_blob, env: [] } : undefined
    const sealed = kept ?? sealCredential(ctx, row.kind, input, credentialEnv(ctx, row))
    for (const set of mountedSets(ctx, id)) {
      const clash = envCollision(ctx, set, { id, keys: sealed.env.map((entry) => entry.key) })
      if (clash)
        throw conflict(
          `${clash.key} is also set by "${clash.names.find((n) => n !== row.name) ?? clash.names[0]}", which is in use together with this credential.`,
        )
    }
    if (row.kind === "env") checkServicesAccept(ctx, id, sealed.env)
    ctx.db.run(
      "UPDATE credentials SET name = ?, description = ?, confidentiality = ?, target_domains = ?, encrypted_blob = ?, updated = ? WHERE id = ?",
      input.name,
      input.description,
      input.confidentiality,
      domains,
      sealed.blob,
      nowIso(),
      id,
    )
    writeAcl(ctx, "credential", id, acl)
    revalidate(ctx)
  })
}

export function refreshStorageState(ctx: Ctx, actor: UserRow, id: string, input: { targetDomains: string[]; storageState: StorageState }): void {
  ctx.db.tx(() => {
    const { row, state } = existing<CredentialRow>(ctx, "credential", id)
    if (row.kind !== "storage_state") throw notFound("Credential")
    assertScopedWrite(ctx, actor, state)
    ctx.db.run(
      "UPDATE credentials SET target_domains = ?, encrypted_blob = ?, updated = ? WHERE id = ?",
      JSON.stringify(normalizeDomains(input.targetDomains)),
      sealJson(ctx.key, input.storageState),
      nowIso(),
      id,
    )
  })
}

function mergeHeaders(headers: HeaderEntry[], previous: StoredHeader[], sameOrigin = true): StoredHeader[] {
  const seen = new Set<string>()
  return headers.map((header) => {
    const kept = header.value === null ? previous.find((p) => p.name.toLowerCase() === header.name.trim().toLowerCase()) : undefined
    const value = header.value ?? kept?.value
    if (!header.name.trim()) throw invalid("Header names can't be empty.")
    if (value === undefined) throw invalid(`Enter a value for the ${header.name} header.`)
    if (kept?.secret && !sameOrigin) throw invalid(`Re-enter the value of the ${header.name} header: the connector now points at a different server.`)
    if (kept?.secret && !header.secret) throw invalid(`Re-enter the value of the ${header.name} header to make it visible.`)
    const name = header.name.trim()
    if (seen.has(name.toLowerCase())) throw invalid(`The ${name} header is listed twice.`)
    seen.add(name.toLowerCase())
    if (!/^[!#$%&'*+.^_`|~\w-]+$/.test(name))
      throw invalid(`"${name}" can't be used as a header name. Use letters, digits and hyphens, without a colon or spaces.`)
    if (!/^[\t\x20-\x7e\x80-\xff]*$/.test(value)) {
      throw invalid(`The value of the ${name} header has characters that can't be sent in a header, such as line breaks or curly quotes.`)
    }
    return { name, value, secret: header.secret }
  })
}

function normalizeUrl(raw: string): string {
  const match = /^(https?):\/\/(.+)$/i.exec(raw.trim())
  const url = match && URL.canParse(raw.trim()) ? new URL(raw.trim()) : undefined
  if (!match || !url?.hostname) throw invalid("Connector URLs must start with http:// or https:// and include a host.")
  if (url.username || url.password)
    throw invalid("Connector URLs can't contain a user name or password. Put the token in an Authorization header marked as secret instead.")
  return `${match[1]!.toLowerCase()}://${match[2]}`
}

export function mcpHeaders(ctx: Ctx, row: Pick<McpServerRow, "encrypted_headers">): StoredHeader[] {
  return openJson<StoredHeader[]>(ctx.key, row.encrypted_headers)
}

export function createMcpServer(ctx: Ctx, actor: UserRow, input: McpServerInput & { scope: Scope }): string {
  return ctx.db.tx(() => {
    const acl = resolveAcl(input.scope, input)
    assertWritable(ctx, actor, { scope: input.scope, confidentiality: input.confidentiality, acl })
    assertName(ctx, "mcp_server", input.scope, input.name)
    const id = newId("mcp")
    const now = nowIso()
    ctx.db.run(
      `INSERT INTO mcp_servers (id, scope, name, created_by_user_id, url, encrypted_headers, confidentiality, integrity, description, created, updated)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.scope,
      input.name,
      actor.id,
      normalizeUrl(input.url),
      sealJson(ctx.key, mergeHeaders(input.headers, [])),
      input.confidentiality,
      input.integrity,
      input.description,
      now,
      now,
    )
    writeAcl(ctx, "mcp_server", id, acl)
    return id
  })
}

export function updateMcpServer(ctx: Ctx, actor: UserRow, id: string, input: McpServerInput): void {
  ctx.db.tx(() => {
    const { row, state } = existing<McpServerRow>(ctx, "mcp_server", id)
    const acl = resolveAcl(state.scope, input)
    assertWritable(ctx, actor, state)
    assertWritable(ctx, actor, { scope: state.scope, confidentiality: input.confidentiality, acl })
    if (input.name !== row.name) {
      assertName(ctx, "mcp_server", state.scope, input.name, id)
      assertNameFreeWhereEnabled(ctx, "mcp_server", input.name, { resourceId: id })
    }
    const url = normalizeUrl(input.url)
    ctx.db.run(
      "UPDATE mcp_servers SET name = ?, url = ?, encrypted_headers = ?, confidentiality = ?, integrity = ?, description = ?, updated = ? WHERE id = ?",
      input.name,
      url,
      sealJson(ctx.key, mergeHeaders(input.headers, mcpHeaders(ctx, row), new URL(url).origin === new URL(row.url).origin)),
      input.confidentiality,
      input.integrity,
      input.description,
      nowIso(),
      id,
    )
    writeAcl(ctx, "mcp_server", id, acl)
    revalidate(ctx)
  })
}

export function deleteScoped(ctx: Ctx, actor: UserRow, kind: ScopedKind, id: string): void {
  ctx.db.tx(() => {
    assertWritable(ctx, actor, existing(ctx, kind, id).state)
    ctx.db.run(`DELETE FROM ${RESOURCE_TABLES[kind]} WHERE id = ?`, id)
    ctx.db.run("DELETE FROM resource_acls WHERE resource_kind = ? AND resource_id = ?", kind, id)
    ctx.db.run("DELETE FROM workspace_resources WHERE resource_kind = ? AND resource_id = ?", kind, id)
    revalidate(ctx)
  })
}

export function setResourceEnabled(ctx: Ctx, actor: UserRow, workspaceId: string, kind: ResourceKind, resourceId: string, enabled: boolean): void {
  ctx.db.tx(() => {
    const w = administeredWorkspace(ctx, actor, workspaceId)
    const resource = getLabeled(ctx, kind, resourceId)
    if (!resource) throw notFound("That resource")
    if (enabled) {
      const reason = ineligibility(ctx, w, kind, resource)
      if (reason) throw conflict(`"${resource.name}" can't be used on this workspace: ${reason}`)
      if (kind !== "data_source") assertNameFreeWhereEnabled(ctx, kind, resource.name, { workspaceId, resourceId })
      ctx.db.run("INSERT OR IGNORE INTO workspace_resources (workspace_id, resource_kind, resource_id) VALUES (?, ?, ?)", workspaceId, kind, resourceId)
    } else {
      if (resource.owner_workspace_id === workspaceId) throw conflict("Past session logs are always available to their own workspace.")
      ctx.db.run("DELETE FROM workspace_resources WHERE workspace_id = ? AND resource_kind = ? AND resource_id = ?", workspaceId, kind, resourceId)
    }
    revalidate(ctx)
  })
}

export function storageSummary(state: StorageState): StorageDomain[] {
  const domains = new Map<string, StorageDomain>()
  const entry = (domain: string) => {
    const key = domain.replace(/^\./, "")
    if (!domains.has(key)) domains.set(key, { domain: key, cookies: 0, origins: 0 })
    return domains.get(key)!
  }
  for (const cookie of state.cookies ?? []) entry(cookie.domain).cookies++
  for (const origin of state.origins ?? []) entry(URL.canParse(origin.origin) ? new URL(origin.origin).hostname : origin.origin).origins++
  return [...domains.values()].sort((a, b) => a.domain.localeCompare(b.domain))
}
