import type { Confidentiality, Principal, Scope } from "../../shared/model.ts"
import type { Ctx } from "../context.ts"
import type { UserRow, WorkspaceRow } from "../db/rows.ts"
import { forbidden, notFound } from "../errors.ts"
import type { Stream } from "../runtime.ts"
import type { DataSourceRow } from "./data-sources.ts"

export type AclKind = "data_source" | "trigger_channel" | "credential" | "mcp_server"
export type Labeled = { id: string; confidentiality: Confidentiality; scope?: string; owner_workspace_id?: string | null }

export const isSysAdmin = (user: UserRow) => user.role === "system_admin"

export function getUser(ctx: Ctx, id: string | null | undefined): UserRow | undefined {
  return id ? ctx.db.get<UserRow>("SELECT * FROM users WHERE id = ?", id) : undefined
}

export function requireActive(ctx: Ctx, userId: string): UserRow {
  const user = getUser(ctx, userId)
  if (!user || user.disabled) throw forbidden("This account is disabled.")
  return user
}

export function getWorkspace(ctx: Ctx, id: string): WorkspaceRow | undefined {
  if (ctx.runtime.deletingWorkspaces.has(id)) return undefined
  return ctx.db.get<WorkspaceRow>("SELECT * FROM workspaces WHERE id = ?", id)
}

export function groupMemberIds(ctx: Ctx, groupId: string): string[] {
  return ctx.db.all<{ user_id: string }>("SELECT user_id FROM group_members WHERE group_id = ?", groupId).map((r) => r.user_id)
}

export function memberIds(ctx: Ctx, w: WorkspaceRow): string[] {
  return w.owner_kind === "user" ? [w.owner_id] : groupMemberIds(ctx, w.owner_id)
}

export const isMember = (ctx: Ctx, userId: string, w: WorkspaceRow) => memberIds(ctx, w).includes(userId)

export function memberWorkspaces(ctx: Ctx, userId: string): WorkspaceRow[] {
  return ctx.db
    .all<WorkspaceRow>(
      `SELECT * FROM workspaces WHERE (owner_kind = 'user' AND owner_id = ?)
         OR (owner_kind = 'group' AND owner_id IN (SELECT group_id FROM group_members WHERE user_id = ?))
       ORDER BY name, id`,
      userId,
      userId,
    )
    .filter((w) => !ctx.runtime.deletingWorkspaces.has(w.id))
}

export function readableDataSources(ctx: Ctx, userId: string): DataSourceRow[] {
  return ctx.db.all<DataSourceRow>(
    `SELECT * FROM data_sources d WHERE d.kind != 'workspace_logs' AND (d.confidentiality = 'PUBLIC' OR EXISTS (
       SELECT 1 FROM resource_acls a WHERE a.resource_kind = 'data_source' AND a.resource_id = d.id AND (
         (a.principal_kind = 'user' AND a.principal_id = ?)
         OR (a.principal_kind = 'group' AND a.principal_id IN (SELECT group_id FROM group_members WHERE user_id = ?)))))`,
    userId,
    userId,
  )
}

export function readableDataSource(ctx: Ctx, userId: string, id: string): DataSourceRow | undefined {
  const dataSource = ctx.db.get<DataSourceRow>("SELECT * FROM data_sources WHERE id = ? AND kind != 'workspace_logs'", id)
  if (!dataSource || dataSource.confidentiality === "PUBLIC") return dataSource
  return aclUserIds(ctx, aclPrincipals(ctx, "data_source", id)).has(userId) ? dataSource : undefined
}

export function isGroupAdmin(ctx: Ctx, userId: string, groupId: string): boolean {
  return !!ctx.db.get("SELECT 1 FROM group_members WHERE group_id = ? AND user_id = ? AND is_admin = 1", groupId, userId)
}

export function isWorkspaceAdmin(ctx: Ctx, userId: string, w: WorkspaceRow): boolean {
  return w.owner_kind === "user" ? w.owner_id === userId : isGroupAdmin(ctx, userId, w.owner_id)
}

export function activeAdminIds(ctx: Ctx, w: WorkspaceRow): string[] {
  if (w.owner_kind === "user") return getUser(ctx, w.owner_id)?.disabled === 0 ? [w.owner_id] : []
  return activeGroupAdminIds(ctx, w.owner_id)
}

export function activeGroupAdminIds(ctx: Ctx, groupId: string): string[] {
  return ctx.db
    .all<{ id: string }>(
      "SELECT u.id FROM group_members m JOIN users u ON u.id = m.user_id WHERE m.group_id = ? AND m.is_admin = 1 AND u.disabled = 0",
      groupId,
    )
    .map((r) => r.id)
}

export function activeMemberIds(ctx: Ctx, w: WorkspaceRow): string[] {
  return memberIds(ctx, w).filter((id) => getUser(ctx, id)?.disabled === 0)
}

export function accessibleWorkspace(ctx: Ctx, actor: UserRow, workspaceId: string): WorkspaceRow {
  const w = getWorkspace(ctx, workspaceId)
  if (!w || getUser(ctx, actor.id)?.disabled !== 0 || !isMember(ctx, actor.id, w)) throw notFound("Workspace")
  return w
}

export function administeredWorkspace(ctx: Ctx, actor: UserRow, workspaceId: string): WorkspaceRow {
  const w = getWorkspace(ctx, workspaceId)
  const live = getUser(ctx, actor.id)
  if (!w || !live || live.disabled || (!isMember(ctx, live.id, w) && !isSysAdmin(live))) throw notFound("Workspace")
  if (!isWorkspaceAdmin(ctx, actor.id, w)) throw forbidden("Only a Workspace Admin can do that.")
  return w
}

export function sandboxWorkspace(ctx: Ctx, actor: UserRow | "operator", workspaceId: string): WorkspaceRow {
  const live = actor === "operator" ? null : getUser(ctx, actor.id)
  if (actor !== "operator" && !(live && isSysAdmin(live) && !live.disabled)) return administeredWorkspace(ctx, actor, workspaceId)
  const w = getWorkspace(ctx, workspaceId)
  if (!w) throw notFound("Workspace")
  return w
}

export function requireSysAdmin(ctx: Ctx, actor: UserRow): UserRow {
  const live = getUser(ctx, actor.id)
  if (!live || live.disabled || !isSysAdmin(live)) throw forbidden("Only a System Admin can do that.")
  return live
}

export function aclPrincipals(ctx: Ctx, kind: AclKind, id: string): Principal[] {
  return ctx.db.all<Principal>(
    "SELECT principal_kind AS kind, principal_id AS id FROM resource_acls WHERE resource_kind = ? AND resource_id = ? ORDER BY principal_kind, principal_id",
    kind,
    id,
  )
}

export function aclUserIds(ctx: Ctx, principals: Principal[]): Set<string> {
  const out = new Set<string>()
  for (const p of principals) {
    if (p.kind === "user") out.add(p.id)
    else for (const id of groupMemberIds(ctx, p.id)) out.add(id)
  }
  return out
}

export function scopeOk(w: Pick<WorkspaceRow, "owner_kind" | "owner_id">, scope: string): boolean {
  return scope === "global" || scope === `${w.owner_kind}:${w.owner_id}`
}

export function ineligibility(ctx: Ctx, w: WorkspaceRow, kind: AclKind, resource: Labeled): string | null {
  if (resource.owner_workspace_id != null) return resource.owner_workspace_id === w.id ? null : "past session logs can only be used in their own workspace."
  if ((kind === "credential" || kind === "mcp_server") && !scopeOk(w, resource.scope ?? "")) {
    return "personal entries can only be used in their owner's personal workspaces, and a group's entries only in that group's workspaces."
  }
  if (resource.confidentiality === "PUBLIC") return null
  const permitted = aclUserIds(ctx, aclPrincipals(ctx, kind, resource.id))
  return memberIds(ctx, w).every((id) => permitted.has(id)) ? null : "not every member is allowed to use it."
}

export const eligible = (ctx: Ctx, w: WorkspaceRow, kind: AclKind, resource: Labeled) => ineligibility(ctx, w, kind, resource) === null

export function notifyMembers(ctx: Ctx, workspaceId: string): void {
  const w = ctx.db.get<WorkspaceRow>("SELECT * FROM workspaces WHERE id = ?", workspaceId)
  ctx.runtime.broadcast("changed", {}, (stream: Stream) => {
    const user = getUser(ctx, stream.userId)
    return !!user && (isSysAdmin(user) || (!!w && isMember(ctx, user.id, w)))
  })
}

export function ownerProblem(ctx: Ctx, w: WorkspaceRow): "user_disabled" | "no_active_admin" | null {
  if (w.owner_kind === "user") return getUser(ctx, w.owner_id)?.disabled === 0 ? null : "user_disabled"
  return activeGroupAdminIds(ctx, w.owner_id).length ? null : "no_active_admin"
}

export const RESOURCE_TABLES = {
  data_source: "data_sources",
  credential: "credentials",
  mcp_server: "mcp_servers",
  trigger_channel: "trigger_channels",
} as const

export function getLabeled(ctx: Ctx, kind: AclKind, id: string): (Labeled & { name: string }) | undefined {
  const columns =
    kind === "data_source"
      ? "id, name, confidentiality, owner_workspace_id"
      : kind === "trigger_channel"
        ? "id, name, confidentiality"
        : "id, name, confidentiality, scope"
  return ctx.db.get(`SELECT ${columns} FROM ${RESOURCE_TABLES[kind]} WHERE id = ?`, id)
}

export function usable(ctx: Ctx, w: WorkspaceRow, kind: "data_source" | "credential" | "mcp_server", id: string): boolean {
  const resource = getLabeled(ctx, kind, id)
  if (!resource || !eligible(ctx, w, kind, resource)) return false
  return linkedTo(ctx, w, kind, id)
}

const linkedTo = (ctx: Ctx, w: WorkspaceRow, kind: AclKind, id: string) =>
  !!ctx.db.get("SELECT 1 FROM workspace_resources WHERE workspace_id = ? AND resource_kind = ? AND resource_id = ?", w.id, kind, id)

export function visibility(
  ctx: Ctx,
  me: UserRow,
  kind: "data_source" | "credential" | "mcp_server",
  resource: Labeled,
  mine: WorkspaceRow[],
): "full" | "name" | "none" {
  if (isSysAdmin(me) || mine.some((w) => eligible(ctx, w, kind, resource))) return "full"
  const { scope, confidentiality } = resource
  if (kind !== "data_source" && canWriteScoped(ctx, me, { scope: scope as Scope, confidentiality, acl: aclPrincipals(ctx, kind, resource.id) })) return "full"
  return mine.some((w) => linkedTo(ctx, w, kind, resource.id)) ? "name" : "none"
}

export type ScopedState = { scope: Scope; confidentiality: Confidentiality; acl: Principal[] }

const NO_PERMISSION = "You don't have permission to do that."
const PUBLIC_REFUSAL = "Only a System Admin can create, change or delete PUBLIC entries."

export function scopedWriteRefusal(ctx: Ctx, actor: UserRow, state: ScopedState): string | null {
  const live = getUser(ctx, actor.id)
  if (!live || live.disabled) return NO_PERMISSION
  if (isSysAdmin(live)) return null
  if (state.scope.startsWith("user:")) {
    if (state.scope !== `user:${live.id}`) return NO_PERMISSION
    if (state.confidentiality === "PUBLIC") return PUBLIC_REFUSAL
    return state.acl.length === 1 && state.acl[0]!.kind === "user" && state.acl[0]!.id === live.id ? null : NO_PERMISSION
  }
  if (state.scope === "global" || !isGroupAdmin(ctx, live.id, state.scope.slice("group:".length))) return NO_PERMISSION
  if (state.confidentiality === "PUBLIC") return PUBLIC_REFUSAL
  return state.acl.every((p) => p.kind === "group" && isGroupAdmin(ctx, live.id, p.id))
    ? null
    : "Only a System Admin can create, change or delete entries shared with individual people or with groups you don't administer."
}

export const canWriteScoped = (ctx: Ctx, actor: UserRow, state: ScopedState) => scopedWriteRefusal(ctx, actor, state) === null

export function canUseScope(ctx: Ctx, actor: UserRow, scope: Scope): boolean {
  const live = getUser(ctx, actor.id)
  if (!live || live.disabled) return false
  if (isSysAdmin(live)) return true
  if (scope === "global") return false
  if (scope.startsWith("user:")) return scope === `user:${live.id}`
  return isGroupAdmin(ctx, live.id, scope.slice("group:".length))
}

export function scopeTargetExists(ctx: Ctx, scope: Scope): boolean {
  if (scope === "global") return true
  const [kind, id] = [scope.slice(0, scope.indexOf(":")), scope.slice(scope.indexOf(":") + 1)]
  return !!ctx.db.get(`SELECT 1 FROM ${kind === "group" ? "groups" : "users"} WHERE id = ?`, id)
}

export function principalsExist(ctx: Ctx, acl: Principal[]): boolean {
  return acl.every((p) => !!ctx.db.get(`SELECT 1 FROM ${p.kind === "group" ? "groups" : "users"} WHERE id = ?`, p.id))
}
