import type { Credential, ID, McpServer, Principal, Scope, Snapshot, User, Workspace } from "./types"

type Db = Snapshot
type Scoped = Pick<Credential, "scope" | "confidentiality" | "acl">

export const isSysAdmin = (u: User) => u.role === "system_admin"

export function userName(db: Db, id: ID | null): string {
  return db.users.find((u) => u.id === id)?.username ?? "unknown"
}

function groupName(db: Db, id: ID): string {
  return db.groups.find((g) => g.id === id)?.name ?? "unknown group"
}

export const principalName = (db: Db, p: Principal) => (p.kind === "group" ? groupName(db, p.id) : userName(db, p.id))

export function workspaceMembers(db: Db, w: Workspace): ID[] {
  if (w.ownerKind === "user") return [w.ownerId]
  return db.groups.find((g) => g.id === w.ownerId)?.members.map((m) => m.userId) ?? []
}

export const isMember = (db: Db, u: User, w: Workspace) => workspaceMembers(db, w).includes(u.id)

const isGroupAdmin = (db: Db, u: User, groupId: ID) => !!db.groups.find((g) => g.id === groupId)?.members.some((m) => m.userId === u.id && m.isAdmin)

export function activeAdmins(db: Db, groupId: ID): ID[] {
  const members = db.groups.find((g) => g.id === groupId)?.members ?? []
  return members.filter((m) => m.isAdmin && !db.users.find((u) => u.id === m.userId)?.disabled).map((m) => m.userId)
}

export function isOnlyAdmin(db: Db, groupId: ID, userId: ID): boolean {
  const admins = activeAdmins(db, groupId)
  return admins.length === 1 && admins[0] === userId
}

export function isWorkspaceAdmin(db: Db, u: User, w: Workspace): boolean {
  return w.ownerKind === "user" ? w.ownerId === u.id : isGroupAdmin(db, u, w.ownerId)
}

export function ownerLabel(db: Db, w: Workspace): string {
  return w.ownerKind === "user" ? userName(db, w.ownerId) : groupName(db, w.ownerId)
}

export const myWorkspaces = (db: Db, u: User) => db.workspaces.filter((w) => isMember(db, u, w))
export const personalWorkspaces = (db: Db, u: User) => db.workspaces.filter((w) => w.ownerKind === "user" && w.ownerId === u.id)
export const personalWorkspaceLimit = (db: Db, u: User) => (isSysAdmin(u) ? Infinity : db.limits.maxPersonalWorkspacesPerUser)
export const atWorkspaceLimit = (db: Db, u: User) => personalWorkspaces(db, u).length >= personalWorkspaceLimit(db, u)

function aclUsers(db: Db, acl: Principal[]): Set<ID> {
  const out = new Set<ID>()
  for (const p of acl) {
    if (p.kind === "user") out.add(p.id)
    else db.groups.find((g) => g.id === p.id)?.members.forEach((m) => out.add(m.userId))
  }
  return out
}

export function uncoveredFor(db: Db, w: Workspace, userId: ID): string[] {
  return [
    ...db.dataSources.filter((d) => d.ownerWorkspaceId === null && w.enabledDataSourceIds.includes(d.id)),
    ...db.credentials.filter((c) => w.enabledCredentialIds.includes(c.id)),
    ...db.mcpServers.filter((m) => w.enabledMcpServerIds.includes(m.id)),
    ...db.triggerChannels.filter((t) => t.workspaceId === w.id),
  ]
    .filter((r) => r.confidentiality === "PRIVATE" && !r.acl.some((p) => p.kind === "group" && p.id === w.ownerId) && !aclUsers(db, r.acl).has(userId))
    .map((r) => r.name)
}

export function scopeOk(w: Workspace, scope: Scope): boolean {
  return scope === "global" || scope === `${w.ownerKind}:${w.ownerId}`
}

export function whyIneligible(db: Db, w: Workspace, res: { id: ID; scope?: Scope }): string | null {
  if (!w.ineligibleIds.includes(res.id)) return null
  return !res.scope || scopeOk(w, res.scope)
    ? "not every workspace member is on its access list"
    : `it is ${scopeOwner(db, res.scope)}, so it can't be used on this workspace`
}

function scopeOwner(db: Db, scope: Scope): string {
  if (scope === "global") return "shared with everyone"
  return scope.startsWith("group:") ? `owned by the ${groupName(db, scope.slice(6))} group` : `owned by ${userName(db, scope.slice(5))}`
}

export function scopeLabel(db: Db, scope: Scope): string {
  if (scope === "global") return "Global"
  if (scope.startsWith("group:")) return `Group · ${groupName(db, scope.slice(6))}`
  return `Personal · ${userName(db, scope.slice(5))}`
}

export function canWriteScoped(db: Db, u: User, res: Scoped): boolean {
  if (u.disabled) return false
  if (isSysAdmin(u)) return true
  if (res.scope === "global" || res.confidentiality === "PUBLIC") return false
  if (res.scope.startsWith("user:")) return res.scope === `user:${u.id}` && res.acl.length === 1 && res.acl[0].kind === "user" && res.acl[0].id === u.id
  return isGroupAdmin(db, u, res.scope.slice(6)) && res.acl.length > 0 && res.acl.every((p) => p.kind === "group" && isGroupAdmin(db, u, p.id))
}

export function creatableScopes(db: Db, u: User): Scope[] {
  const scopes: Scope[] = [`user:${u.id}`]
  for (const g of db.groups) if (isSysAdmin(u) || isGroupAdmin(db, u, g.id)) scopes.push(`group:${g.id}`)
  if (isSysAdmin(u)) scopes.push("global")
  return scopes
}

const usableIn = (w: Workspace, enabled: ID[]) => (item: { id: ID }) => enabled.includes(item.id) && !w.ineligibleIds.includes(item.id)
export const usableCredentials = (db: Db, w: Workspace): Credential[] => db.credentials.filter(usableIn(w, w.enabledCredentialIds))
export const envCredentials = (db: Db, w: Workspace): Credential[] => usableCredentials(db, w).filter((c) => c.kind === "env")
export const usableConnectors = (db: Db, w: Workspace): McpServer[] => db.mcpServers.filter(usableIn(w, w.enabledMcpServerIds))

export function unavailableAccess(db: Db, w: Workspace, credentialIds: ID[], mcpServerIds: ID[]): { id: ID; name: string }[] {
  const off = (ids: ID[], enabled: ID[]) => ids.filter((id) => !enabled.includes(id) || w.ineligibleIds.includes(id))
  const known = [...db.credentials, ...db.mcpServers]
  return [...off(credentialIds, w.enabledCredentialIds), ...off(mcpServerIds, w.enabledMcpServerIds)].map((id) => ({
    id,
    name: known.find((r) => r.id === id)?.name ?? "A credential or connector you can't see",
  }))
}

export function restoredOwner(db: Db, w: Workspace, error: string | null | undefined): "user_disabled" | "no_active_admin" | null {
  if (error === "user_disabled") return db.users.find((u) => u.id === w.ownerId)?.disabled === false ? error : null
  return error === "no_active_admin" && activeAdmins(db, w.ownerId).length > 0 ? error : null
}

export function workspaceAdminNames(db: Db, w: Workspace): string[] {
  const ids = w.ownerKind === "user" ? [w.ownerId] : activeAdmins(db, w.ownerId)
  return ids.map((id) => userName(db, id))
}
