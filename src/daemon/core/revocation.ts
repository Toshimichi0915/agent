import type { Ctx } from "../context.ts"
import { removeHomes, SAY, stopShells } from "../ssh/shells.ts"
import { activeGroupAdminIds } from "./acl.ts"
import { enforceLoginVms } from "./loginvm.ts"
import { emit } from "./notify.ts"
import { revalidate } from "./revalidate.ts"
import { abortSession, evictSession, NON_TERMINAL_SQL, sweepSubagents, voidApproval } from "./sessions.ts"

type ActorError = "user_disabled" | "access_revoked"

function groupWorkspaceIds(ctx: Ctx, groupId: string): string[] {
  return ctx.db.all<{ id: string }>("SELECT id FROM workspaces WHERE owner_kind = 'group' AND owner_id = ?", groupId).map((r) => r.id)
}

function revokeActor(ctx: Ctx, userId: string, workspaceIds: string[], error: ActorError): void {
  const inScope = "workspace_id IN (SELECT value FROM json_each(?))"
  const ids = JSON.stringify(workspaceIds)
  const sessions = ctx.db.all<{ id: string; status: string }>(
    `SELECT id, status FROM sessions WHERE ${inScope} AND current_actor_user_id = ? AND ${NON_TERMINAL_SQL}`,
    ids,
    userId,
  )
  for (const session of sessions) {
    if (session.status === "running" || session.status === "queued") abortSession(ctx, session.id, error)
    else {
      sweepSubagents(ctx, session.id, { status: "aborted", error }, { deliverAll: true })
      evictSession(ctx, session.id, { closeMcp: true })
    }
  }
  const approvals = ctx.db.all<{ id: string }>(
    `SELECT a.id FROM approvals a JOIN sessions s ON s.id = a.session_id
     WHERE a.status = 'pending' AND s.${inScope} AND (a.requested_by_user_id = ? OR s.current_actor_user_id = ?)`,
    ids,
    userId,
    userId,
  )
  for (const approval of approvals) voidApproval(ctx, approval.id, error)
}

export function enforceGroupAdmins(ctx: Ctx, groupId: string): void {
  ctx.db.tx(() => {
    if (activeGroupAdminIds(ctx, groupId).length) return
    const sessions = ctx.db.all<{ id: string; workspace_id: string }>(
      `SELECT s.id, s.workspace_id FROM sessions s JOIN workspaces w ON w.id = s.workspace_id
       WHERE w.owner_kind = 'group' AND w.owner_id = ? AND s.is_scheduled = 1 AND s.${NON_TERMINAL_SQL}`,
      groupId,
    )
    for (const session of sessions) {
      abortSession(ctx, session.id, "schedule_unauthorized")
      emit(ctx, "session_failed", { workspaceId: session.workspace_id, sessionId: session.id })
    }
  })
}

export function onUserDisabled(ctx: Ctx, userId: string): void {
  ctx.db.tx(() => {
    ctx.db.run("DELETE FROM console_sessions WHERE user_id = ?", userId)
    ctx.db.run("DELETE FROM enroll_codes WHERE created_by = ?", userId)
    ctx.db.after(() => {
      ctx.runtime.closeStreams((s) => s.userId === userId)
      ctx.embeddings.forgetPaletteQueries(userId)
      ctx.runtime.destroyLoginVms((vm) => vm.startedByUserId === userId)
      stopShells(ctx, (shell) => shell.userId === userId, SAY.disabled)
    })
    const personal = ctx.db.all<{ id: string }>(
      `SELECT s.id FROM sessions s JOIN workspaces w ON w.id = s.workspace_id
       WHERE w.owner_kind = 'user' AND w.owner_id = ? AND s.${NON_TERMINAL_SQL}`,
      userId,
    )
    for (const session of personal) abortSession(ctx, session.id, "user_disabled")
    const groups = ctx.db.all<{ group_id: string; is_admin: number }>("SELECT group_id, is_admin FROM group_members WHERE user_id = ?", userId)
    revokeActor(
      ctx,
      userId,
      groups.flatMap((g) => groupWorkspaceIds(ctx, g.group_id)),
      "user_disabled",
    )
    for (const group of groups) if (group.is_admin) enforceGroupAdmins(ctx, group.group_id)
  })
}

export function onGroupMemberRemoved(ctx: Ctx, groupId: string, userId: string): void {
  ctx.db.tx(() => {
    const workspaceIds = groupWorkspaceIds(ctx, groupId)
    ctx.db.run("DELETE FROM notifications WHERE user_id = ? AND workspace_id IN (SELECT value FROM json_each(?))", userId, JSON.stringify(workspaceIds))
    ctx.db.after(() => {
      stopShells(ctx, (shell) => shell.userId === userId && workspaceIds.includes(shell.workspaceId), SAY.removed)
      for (const workspaceId of workspaceIds) void removeHomes(ctx, workspaceId, userId)
    })
    revokeActor(ctx, userId, workspaceIds, "access_revoked")
    revalidate(ctx)
    enforceGroupAdmins(ctx, groupId)
  })
}

export function onGroupAdminDemoted(ctx: Ctx, groupId: string): void {
  ctx.db.tx(() => {
    enforceLoginVms(ctx)
    enforceGroupAdmins(ctx, groupId)
  })
}

export function onSysAdminDemoted(ctx: Ctx, userId: string): void {
  ctx.db.tx(() => {
    ctx.db.run("DELETE FROM enroll_codes WHERE created_by = ?", userId)
    ctx.db.after(() => ctx.runtime.destroyLoginVms((vm) => vm.startedByUserId === userId))
  })
}
