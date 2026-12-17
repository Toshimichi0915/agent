import type { Confidentiality, Integrity } from "../../shared/model.ts"
import type { Ctx } from "../context.ts"
import { nowIso } from "../crypto.ts"
import type { SessionRow, WorkspaceRow } from "../db/rows.ts"
import { activeAdminIds, getUser, getWorkspace, isMember } from "./acl.ts"

export type SourceKind =
  "data_source" | "web" | "web_logs" | "service_logs" | "trigger_channel" | "rollback" | "upload" | "browser" | "mcp" | "schedule_check" | "schedule_logs"
export type Access = { kind: SourceKind; ref: string; confidentiality: Confidentiality; integrity: Integrity; piFlagged?: boolean }

export function recordAccess(ctx: Ctx, sessionId: string, access: Access): void {
  ctx.db.tx(() =>
    ctx.db.run(
      `INSERT INTO session_accesses (session_id, source_kind, source_ref, confidentiality, integrity, pi_flagged, first_seen) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id, source_kind, source_ref) DO UPDATE SET
         confidentiality = CASE WHEN excluded.confidentiality = 'PRIVATE' THEN 'PRIVATE' ELSE confidentiality END,
         integrity = CASE WHEN excluded.integrity = 'TAINTED' THEN 'TAINTED' ELSE integrity END,
         pi_flagged = MAX(pi_flagged, excluded.pi_flagged)`,
      sessionId,
      access.kind,
      access.ref,
      access.confidentiality,
      access.integrity,
      access.piFlagged ? 1 : 0,
      nowIso(),
    ),
  )
}

export function scheduleAuthorized(ctx: Ctx, w: WorkspaceRow): boolean {
  return activeAdminIds(ctx, w).length > 0
}

export function sessionAuthorized(ctx: Ctx, session: SessionRow): WorkspaceRow | null {
  const w = getWorkspace(ctx, session.workspace_id)
  if (!w || ctx.runtime.deletingWorkspaces.has(w.id)) return null
  if (session.is_scheduled) return scheduleAuthorized(ctx, w) ? w : null
  const actor = getUser(ctx, session.current_actor_user_id)
  return actor && !actor.disabled && isMember(ctx, actor.id, w) ? w : null
}
