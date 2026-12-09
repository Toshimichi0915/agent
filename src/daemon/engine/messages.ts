import { startsWithSlash } from "../../shared/skills.ts"
import { queuedSkillText } from "../../shared/wording.ts"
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
import { scanWorkspace } from "./discovery.ts"
import { currentSnapshot } from "./instructions.ts"
import { invocationsFor, preparedWith, startTurn, type Prepared } from "./skills.ts"
import { userBlocksAfter } from "./transcript.ts"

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

export async function deliverPending(ctx: Ctx, session: SessionRow, w: WorkspaceRow): Promise<LlmBlock[]> {
  const waiting = ctx.db.tx(() => deliverable(ctx, session, w))
  if (!waiting.length) return []
  const actor = currentSnapshot(ctx, session.id)?.snapshot.actorUserId
  const scan = waiting.some((row) => startsWithSlash(row.text) || row.user_id !== actor) ? await scanWorkspace(w, ctx.config.instructions, session.cwd) : null
  const turns = new Map<string, { prepared: Prepared; problem?: string }>()
  for (const row of scan ? waiting : []) {
    const found = invocationsFor(ctx, row.user_id, scan!, row.text)
    turns.set(
      row.id,
      Array.isArray(found) ? { prepared: await preparedWith(ctx, w, scan!, found) } : { prepared: await preparedWith(ctx, w, scan!), problem: found.reason },
    )
  }
  return ctx.db.tx(() => {
    const rows = deliverable(ctx, session, w).filter((row) => waiting.some((ready) => ready.id === row.id))
    const before = ctx.db.get<{ seq: number }>("SELECT coalesce(max(seq), 0) AS seq FROM session_events WHERE session_id = ?", session.id)!.seq
    for (const row of rows) {
      ctx.db.run("DELETE FROM pending_messages WHERE id = ?", row.id)
      ctx.db.run("UPDATE sessions SET current_actor_user_id = ?, updated = ? WHERE id = ?", row.user_id, nowIso(), session.id)
      const turn = turns.get(row.id)
      startTurn(ctx, session.id, w, turn?.prepared ?? null, () =>
        addUserMessage(ctx, session, row.user_id, { text: row.text, attachmentIds: json<string[]>(row.attachment_ids) }),
      )
      if (turn?.problem) appendEvent(ctx, session, "system_notice", { text: queuedSkillText(turn.problem) })
    }
    return userBlocksAfter(ctx, session, w, before)
  })
}
