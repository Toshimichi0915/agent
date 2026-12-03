import type { Ctx } from "../context.ts"
import { newId, nowIso } from "../crypto.ts"
import type { UserRow } from "../db/rows.ts"
import { conflict, invalid, notFound } from "../errors.ts"
import { getUser, requireSysAdmin } from "./acl.ts"
import { revalidate } from "./revalidate.ts"
import { onGroupAdminDemoted, onGroupMemberRemoved } from "./revocation.ts"

function groupName(ctx: Ctx, raw: string, exceptId?: string): string {
  const name = raw.trim()
  if (!name || name.length > 64) throw invalid("Group names use 1–64 characters.")
  if (ctx.db.get("SELECT 1 FROM groups WHERE name = ? AND id != ?", name, exceptId ?? "")) throw conflict("A group with that name already exists.")
  return name
}

function requireGroup(ctx: Ctx, id: string): void {
  if (!ctx.db.get("SELECT 1 FROM groups WHERE id = ?", id)) throw notFound("Group")
}

export function createGroup(ctx: Ctx, actor: UserRow, name: string): string {
  return ctx.db.tx(() => {
    requireSysAdmin(ctx, actor)
    const id = newId("g")
    ctx.db.run("INSERT INTO groups (id, name, created) VALUES (?, ?, ?)", id, groupName(ctx, name), nowIso())
    return id
  })
}

export function renameGroup(ctx: Ctx, actor: UserRow, id: string, name: string): void {
  ctx.db.tx(() => {
    requireSysAdmin(ctx, actor)
    requireGroup(ctx, id)
    ctx.db.run("UPDATE groups SET name = ? WHERE id = ?", groupName(ctx, name, id), id)
  })
}

export type GroupBlocker = { kind: "workspace" | "credential" | "mcp_server"; id: string; name: string }

export function groupBlockers(ctx: Ctx, id: string): GroupBlocker[] {
  const scope = `group:${id}`
  return [
    ...ctx.db.all<GroupBlocker>("SELECT 'workspace' AS kind, id, name FROM workspaces WHERE owner_kind = 'group' AND owner_id = ?", id),
    ...ctx.db.all<GroupBlocker>("SELECT 'credential' AS kind, id, name FROM credentials WHERE scope = ?", scope),
    ...ctx.db.all<GroupBlocker>("SELECT 'mcp_server' AS kind, id, name FROM mcp_servers WHERE scope = ?", scope),
  ]
}

export function deleteGroup(ctx: Ctx, actor: UserRow, id: string): void {
  ctx.db.tx(() => {
    requireSysAdmin(ctx, actor)
    requireGroup(ctx, id)
    const blockers = groupBlockers(ctx, id)
    if (blockers.length) throw conflict("This group still owns workspaces, credentials or connectors.", { blockers })
    ctx.db.run("DELETE FROM groups WHERE id = ?", id)
    ctx.db.run("DELETE FROM resource_acls WHERE principal_kind = 'group' AND principal_id = ?", id)
    revalidate(ctx)
  })
}

export function setGroupMember(ctx: Ctx, actor: UserRow, groupId: string, userId: string, isAdmin: boolean): void {
  ctx.db.tx(() => {
    requireSysAdmin(ctx, actor)
    requireGroup(ctx, groupId)
    if (!getUser(ctx, userId)) throw notFound("User")
    const existing = ctx.db.get<{ is_admin: number }>("SELECT is_admin FROM group_members WHERE group_id = ? AND user_id = ?", groupId, userId)
    ctx.db.run(
      "INSERT INTO group_members (group_id, user_id, is_admin) VALUES (?, ?, ?) ON CONFLICT(group_id, user_id) DO UPDATE SET is_admin = excluded.is_admin",
      groupId,
      userId,
      isAdmin ? 1 : 0,
    )
    if (!existing) revalidate(ctx)
    else if (existing.is_admin && !isAdmin) onGroupAdminDemoted(ctx, groupId)
  })
}

export function removeGroupMember(ctx: Ctx, actor: UserRow, groupId: string, userId: string): void {
  ctx.db.tx(() => {
    requireSysAdmin(ctx, actor)
    if (!ctx.db.run("DELETE FROM group_members WHERE group_id = ? AND user_id = ?", groupId, userId).changes) throw notFound("That member")
    onGroupMemberRemoved(ctx, groupId, userId)
  })
}
