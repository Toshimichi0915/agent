import type { Ctx } from "../context.ts"
import { recordAccess } from "../core/access.ts"
import { getUser, isMember } from "../core/acl.ts"
import { appendEvent, dropPendingMessages } from "../core/sessions.ts"
import type { UploadRow } from "../core/uploads.ts"
import { newId, nowIso } from "../crypto.ts"
import { json } from "../db/index.ts"
import type { PendingMessageRow, SessionRow, WorkspaceRow } from "../db/rows.ts"
import { invalid } from "../errors.ts"
import type { LlmBlock } from "../llm/index.ts"
import { userMessageBlocks } from "./transcript.ts"

export type Message = { text: string; attachmentIds: string[] }

const upload = (ctx: Ctx, workspaceId: string, id: string) =>
  ctx.db.get<UploadRow>("SELECT * FROM workspace_uploads WHERE id = ? AND workspace_id = ?", id, workspaceId)

export function assertUploads(ctx: Ctx, workspaceId: string, ids: string[]): void {
  if (ids.some((id) => !upload(ctx, workspaceId, id))) throw invalid("An attached file no longer exists. Remove it and try again.")
}

export function addUserMessage(ctx: Ctx, session: SessionRow, userId: string, message: Message): number {
  const attachmentIds = [...new Set(message.attachmentIds)]
  for (const id of attachmentIds) {
    const row = upload(ctx, session.workspace_id, id)
    if (row) recordAccess(ctx, session.id, { kind: "upload", ref: row.id, confidentiality: "PUBLIC", integrity: "TAINTED", piFlagged: !!row.pi_flagged })
  }
  return appendEvent(ctx, session, "user_msg", { text: message.text.trim(), userId, attachmentIds })
}

export function addPendingMessage(ctx: Ctx, session: SessionRow, userId: string, message: Message): void {
  ctx.db.run(
    "INSERT INTO pending_messages (id, session_id, user_id, text, attachment_ids, created) VALUES (?, ?, ?, ?, ?, ?)",
    newId("pm"),
    session.id,
    userId,
    message.text.trim(),
    JSON.stringify([...new Set(message.attachmentIds)]),
    nowIso(),
  )
}

function deliverable(ctx: Ctx, session: SessionRow, w: WorkspaceRow): PendingMessageRow[] {
  const rows = ctx.db.all<PendingMessageRow>("SELECT * FROM pending_messages WHERE session_id = ? AND returned = 0 ORDER BY rowid", session.id)
  const allowed = (row: PendingMessageRow) => getUser(ctx, row.user_id)?.disabled === 0 && isMember(ctx, row.user_id, w)
  dropPendingMessages(
    ctx,
    session.workspace_id,
    rows.filter((row) => !allowed(row)),
  )
  return rows.filter(allowed)
}

export const hasPending = (ctx: Ctx, session: SessionRow, w: WorkspaceRow) => ctx.db.tx(() => deliverable(ctx, session, w).length > 0)

export function deliverPending(ctx: Ctx, session: SessionRow, w: WorkspaceRow): LlmBlock[] {
  return ctx.db.tx(() => {
    const rows = deliverable(ctx, session, w)
    ctx.db.run("DELETE FROM pending_messages WHERE session_id = ? AND returned = 0", session.id)
    const blocks: LlmBlock[] = []
    for (const row of rows) {
      const seq = addUserMessage(ctx, session, row.user_id, { text: row.text, attachmentIds: json<string[]>(row.attachment_ids) })
      const { payload } = ctx.db.get<{ payload: string }>("SELECT payload FROM session_events WHERE session_id = ? AND seq = ?", session.id, seq)!
      blocks.push(...userMessageBlocks(ctx, w, JSON.parse(payload)))
    }
    const actor = rows.at(-1)?.user_id
    if (actor) ctx.db.run("UPDATE sessions SET current_actor_user_id = ?, updated = ? WHERE id = ?", actor, nowIso(), session.id)
    return blocks
  })
}
