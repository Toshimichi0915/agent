import type { CheckStatus, EventType } from "../../shared/model.ts"
import type { Ctx } from "../context.ts"
import { nowIso } from "../crypto.ts"
import type { SessionRow, UserRow, WorkspaceRow } from "../db/rows.ts"
import { activeAdminIds, activeMemberIds } from "./acl.ts"
import { dispatchExternal } from "./channels.ts"

const APPROVER_EVENTS: EventType[] = [
  "plan_approval_needed",
  "credential_approval_needed",
  "mcp_approval_needed",
  "rollback_approval_needed",
  "classifier_halted",
]
const ADMIN_EVENTS: EventType[] = [
  "schedule_approval_needed",
  "web_site_approval_needed",
  "service_approval_needed",
  "workspace_config_invalid",
  "web_site_crashed",
  "web_vm_stopped",
  "service_crashed",
  "service_vm_stopped",
  "service_update_failed",
  "schedule_check_failed",
  "schedule_check_error",
  "web_site_relay_problem",
  "web_site_purge_failed",
  "web_address_problem",
]
const WEB_EVENTS: EventType[] = ["web_site_crashed", "web_vm_stopped", "web_site_relay_problem", "web_site_purge_failed", "web_address_problem"]
const SERVICE_EVENTS: EventType[] = ["service_crashed", "service_vm_stopped", "service_update_failed"]
const REVOKED_EVENTS: EventType[] = ["resource_revoked", "credential_revoked"]
const CHECK_EVENTS: EventType[] = ["schedule_check_failed", "schedule_check_error"]

export function eligibleApprovers(ctx: Ctx, w: WorkspaceRow, session: SessionRow): string[] {
  if (w.approval_policy === "any_member") return activeMemberIds(ctx, w)
  const actor = session.current_actor_user_id ?? session.initiator_user_id
  return [...new Set([...(actor ? [actor] : []), ...activeAdminIds(ctx, w)])]
}

function recipients(ctx: Ctx, type: EventType, w: WorkspaceRow, session: SessionRow | undefined): string[] {
  const admins = activeAdminIds(ctx, w)
  const actor = session && !session.is_scheduled && session.current_actor_user_id ? [session.current_actor_user_id] : []
  if (type === "turn_completed") return actor
  if (APPROVER_EVENTS.includes(type)) return session ? eligibleApprovers(ctx, w, session) : admins
  if (ADMIN_EVENTS.includes(type)) return admins
  if (REVOKED_EVENTS.includes(type)) return [...admins, ...actor]
  return session && !session.is_scheduled ? actor : admins
}

export const consoleBase = (ctx: Ctx) => ctx.config.console.base_url.replace(/\/$/, "")
export const sessionUrl = (ctx: Ctx, workspaceId: string, sessionId: string) => `${consoleBase(ctx)}/w/${workspaceId}/s/${sessionId}`

export type EmitTarget = {
  workspaceId: string
  sessionId?: string
  alsoUserIds?: string[]
  service?: string
  serviceError?: string
  schedule?: { id: string; name: string; lastCheckStatus: CheckStatus | null }
  title?: string
}

export function emit(ctx: Ctx, type: EventType, target: EmitTarget): void {
  ctx.db.tx(() => {
    const w = ctx.db.get<WorkspaceRow>("SELECT * FROM workspaces WHERE id = ?", target.workspaceId)
    if (!w) return
    const session = target.sessionId ? ctx.db.get<SessionRow>("SELECT * FROM sessions WHERE id = ?", target.sessionId) : undefined
    const active = new Set(activeMemberIds(ctx, w))
    const url = session
      ? sessionUrl(ctx, w.id, session.id)
      : WEB_EVENTS.includes(type)
        ? `${consoleBase(ctx)}/w/${w.id}/apps`
        : SERVICE_EVENTS.includes(type) || target.service
          ? `${consoleBase(ctx)}/w/${w.id}/services`
          : target.schedule
            ? `${consoleBase(ctx)}/w/${w.id}/schedules${CHECK_EVENTS.includes(type) ? `?log=${target.schedule.id}` : ""}`
            : `${consoleBase(ctx)}/settings/workspace/${w.id}/general`
    const schedule = target.schedule ? { schedule_name: target.schedule.name, last_check_status: target.schedule.lastCheckStatus } : {}
    const service = { ...(target.service && { service_name: target.service }), ...(target.serviceError && { last_error: target.serviceError }) }
    const delivered = [...new Set([...recipients(ctx, type, w, session), ...(target.alsoUserIds ?? [])])].filter((userId) => active.has(userId))
    ctx.db.after(
      () =>
        void dispatchExternal(ctx, w.id, delivered, {
          event_type: type,
          workspace_name: w.name,
          session_title: session?.title ?? null,
          console_url: url,
          ...schedule,
          ...service,
          ...(target.title && { title: target.title }),
        }),
    )
    const title = session?.title ?? target.schedule?.name ?? target.title ?? (target.service ? `Service “${target.service}” in ${w.name}` : w.name)
    for (const userId of delivered) notify(ctx, userId, type, { workspaceId: w.id, sessionId: session?.id ?? null, title, url })
  })
}

type Notice = { workspaceId: string | null; sessionId: string | null; title: string; url: string }

export function notify(ctx: Ctx, userId: string, type: EventType, { workspaceId, sessionId, title, url }: Notice): void {
  ctx.db.run(
    "INSERT INTO notifications (workspace_id, user_id, session_id, event_type, title, console_url, created) VALUES (?, ?, ?, ?, ?, ?, ?)",
    workspaceId,
    userId,
    sessionId,
    type,
    title,
    url,
    nowIso(),
  )
}

export function markNotificationsRead(ctx: Ctx, user: UserRow, input: { ids?: number[]; sessionId?: string; read: boolean }): void {
  ctx.db.tx(() => {
    const read = input.read ? 1 : 0
    if (input.ids) for (const id of input.ids) ctx.db.run("UPDATE notifications SET read = ? WHERE id = ? AND user_id = ?", read, id, user.id)
    else if (input.sessionId) ctx.db.run("UPDATE notifications SET read = ? WHERE session_id = ? AND user_id = ?", read, input.sessionId, user.id)
    else ctx.db.run("UPDATE notifications SET read = ? WHERE user_id = ?", read, user.id)
  })
}
