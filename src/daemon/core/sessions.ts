import { MAX_SESSION_TITLE, MAX_TIME_LIMIT_MIN, type Mode } from "../../shared/model.ts"
import { requestCancelledText } from "../../shared/wording.ts"
import type { Ctx } from "../context.ts"
import { newId, nowIso } from "../crypto.ts"
import { json } from "../db/index.ts"
import type { ApprovalRow, PendingMessageRow, SessionRow, UserRow, WorkspaceRow } from "../db/rows.ts"
import { ApiError, invalid } from "../errors.ts"
import { closeApproval } from "./approval-records.ts"
import { upsertWorkspaceLog } from "./logs.ts"
import { removeUploads } from "./uploads.ts"

export const TERMINAL = ["done", "failed", "aborted"] as const
export const isTerminal = (status: string) => (TERMINAL as readonly string[]).includes(status)
export const NON_TERMINAL_SQL = "status NOT IN ('done', 'failed', 'aborted')"

export type EventKind =
  | "user_msg"
  | "trigger_msg"
  | "workspace_context_snapshot"
  | "skill_invocation"
  | "assistant_msg"
  | "tool_call"
  | "tool_result"
  | "classifier_decision"
  | "mode_transition"
  | "system_notice"
  | "context_compaction"

export const NOT_STARTED = "skipped: the turn stopped before this call started"
export type SyntheticResult = "interrupted" | "voided" | typeof NOT_STARTED

export function getSession(ctx: Ctx, id: string): SessionRow | undefined {
  return ctx.db.get<SessionRow>("SELECT * FROM sessions WHERE id = ?", id)
}

export type NewSession = {
  workspace: WorkspaceRow
  actor: UserRow
  entryMode: "plan" | "direct_execution"
  title: string
  trigger?: { channelId: string; threadRef: string }
  status?: "queued" | "waiting"
  cwd?: string
}

export function checkTimeLimit(minutes: number | null): number | null {
  if (minutes != null && !(Number.isInteger(minutes) && minutes >= 1 && minutes <= MAX_TIME_LIMIT_MIN))
    throw invalid(`The time limit must be a whole number of minutes from 1 to ${MAX_TIME_LIMIT_MIN} (24 hours).`)
  return minutes
}

export function timeLimitMin(ctx: Ctx, session: Pick<SessionRow, "mode" | "max_runtime_min">, w: WorkspaceRow | undefined): number {
  if (session.max_runtime_min != null) return session.max_runtime_min
  const { limits } = ctx.config
  return session.mode === "plan"
    ? (w?.default_plan_time_limit_min ?? limits.default_plan_timeout_min)
    : (w?.default_execution_time_limit_min ?? limits.default_execution_timeout_min)
}

export function rearmTimeLimits(ctx: Ctx, workspaceId: string): void {
  for (const [id, turn] of ctx.runtime.turns) if (getSession(ctx, id)?.workspace_id === workspaceId) turn.armTimeLimit?.()
}

export function createSession(ctx: Ctx, input: NewSession): SessionRow {
  return ctx.db.tx(() => {
    const w = input.workspace
    if (w.config_invalid) throw new ApiError(409, "config_invalid", "This workspace needs attention from an admin before new sessions can start.")
    const id = newId("s")
    const now = nowIso()
    ctx.db.run(
      `INSERT INTO sessions (id, workspace_id, initiator_user_id, current_actor_user_id, trigger_channel_id, trigger_thread_ref, entry_mode, mode, status, title,
         budget_usd, created, updated, cwd)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      w.id,
      input.actor.id,
      input.actor.id,
      input.trigger?.channelId ?? null,
      input.trigger?.threadRef ?? null,
      input.entryMode,
      input.entryMode === "plan" ? "plan" : "execution",
      input.status ?? "queued",
      Array.from(input.title.trim().split("\n")[0]!).slice(0, MAX_SESSION_TITLE).join("") || "New session",
      Math.min(w.default_session_usd ?? ctx.config.limits.default_session_usd, w.daily_usd),
      now,
      now,
      input.cwd ?? "",
    )
    if (input.status !== "waiting") ctx.db.after(() => ctx.runtime.dispatch(id))
    return getSession(ctx, id)!
  })
}

export function queueTurn(ctx: Ctx, sessionId: string, actorId: string): void {
  ctx.db.tx(() => {
    ctx.db.run(
      "UPDATE sessions SET status = 'queued', current_actor_user_id = ?, updated = ? WHERE id = ? AND status = 'waiting'",
      actorId,
      nowIso(),
      sessionId,
    )
    ctx.db.after(() => ctx.runtime.dispatch(sessionId))
  })
}

export function appendEvent(
  ctx: Ctx,
  session: { id: string; mode: Mode },
  kind: EventKind,
  payload: Record<string, unknown>,
  cost: { tokensIn?: number; tokensOut?: number; usd?: number } = {},
): number {
  return ctx.db.tx(() => {
    const seq = ctx.db.get<{ seq: number }>("SELECT coalesce(max(seq), 0) + 1 AS seq FROM session_events WHERE session_id = ?", session.id)!.seq
    const scrubbed = ctx.runtime.scrubbers.get(session.id)?.scrub(payload) ?? payload
    ctx.db.run(
      "INSERT INTO session_events (session_id, seq, mode, kind, payload, tokens_in, tokens_out, usd, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      session.id,
      seq,
      session.mode,
      kind,
      JSON.stringify(scrubbed),
      cost.tokensIn ?? 0,
      cost.tokensOut ?? 0,
      cost.usd ?? 0,
      nowIso(),
    )
    return seq
  })
}

export function closeUnanswered(ctx: Ctx, session: { id: string; mode: Mode }, output: SyntheticResult, forModel?: string): void {
  const open = ctx.db.all<{ call_id: string; name: string; blocked: number }>(
    `SELECT json_extract(c.payload, '$.callId') AS call_id, json_extract(c.payload, '$.name') AS name,
       (SELECT json_extract(d.payload, '$.allowed') = 0 AND json_extract(d.payload, '$.override') IS NULL FROM session_events d
        WHERE d.session_id = c.session_id AND d.kind = 'classifier_decision' AND json_extract(d.payload, '$.callId') = json_extract(c.payload, '$.callId')
        ORDER BY d.seq DESC LIMIT 1) AS blocked
     FROM session_events c
     WHERE c.session_id = ? AND c.kind = 'tool_call'
       AND json_extract(c.payload, '$.callId') NOT IN (SELECT json_extract(payload, '$.callId') FROM session_events WHERE session_id = ? AND kind = 'tool_result')
     ORDER BY c.seq`,
    session.id,
    session.id,
  )
  for (const [index, call] of open.entries()) {
    appendEvent(ctx, session, "tool_result", {
      callId: call.call_id,
      name: call.name,
      output: output === "interrupted" && (index > 0 || call.blocked) ? NOT_STARTED : output,
      forModel,
      isError: true,
      synthetic: true,
    })
  }
}

export function markWorkspaceMutated(ctx: Ctx, workspaceId: string, opts: { evictExecution?: boolean } = {}): void {
  ctx.runtime.bumpMutation(workspaceId)
  for (const [sessionId, slot] of [...ctx.runtime.sessionVms.entries()]) {
    const session = getSession(ctx, sessionId)
    if (!slot.vm || session?.workspace_id !== workspaceId || session.status === "running" || ctx.runtime.activeSubagents(sessionId)) continue
    if (session.mode === "plan" || opts.evictExecution) evictSession(ctx, sessionId, { closeMcp: false })
  }
}

export const INBOX_SQL = `session_id = ? AND execution_mode = 'background' AND status <> 'running' AND delivered_at IS NULL
  AND created_parent_event_seq > ? AND actor_user_id IS ?`

export function phaseStart(ctx: Ctx, sessionId: string): number {
  return (
    ctx.db.get<{ seq: number }>(
      "SELECT max(seq) AS seq FROM session_events WHERE session_id = ? AND kind = 'mode_transition' AND json_extract(payload, '$.phaseReset') = 1",
      sessionId,
    )?.seq ?? 0
  )
}

export const inboxArgs = (ctx: Ctx, session: Pick<SessionRow, "id" | "current_actor_user_id">) =>
  [session.id, phaseStart(ctx, session.id), session.current_actor_user_id] as const

export function subagentsBusy(ctx: Ctx, session: SessionRow): string | null {
  const active = ctx.runtime.activeSubagents(session.id)
  const waiting = ctx.db.get<{ n: number }>(`SELECT count(*) AS n FROM subagent_runs WHERE ${INBOX_SQL}`, ...inboxArgs(ctx, session))!.n
  if (!active && !waiting) return null
  return active
    ? `${active === 1 ? "1 subagent is" : `${active} subagents are`} still working. Don't wait for them with Bash: end your turn without calling a tool to get their results when they finish, or stop them with subagent_cancel, then try again.`
    : "Results of background subagents are waiting for you. End your turn without calling a tool to receive them, then try again."
}

export function closeUnansweredRun(ctx: Ctx, run: { id: string; session_id: string; mode: Mode }, output: string): void {
  const open = ctx.db.all<{ call_id: string; name: string; invocation: number }>(
    `SELECT json_extract(c.payload, '$.callId') AS call_id, json_extract(c.payload, '$.name') AS name, c.invocation FROM subagent_events c
     WHERE c.run_id = ? AND c.kind = 'tool_call'
       AND json_extract(c.payload, '$.callId') NOT IN (SELECT json_extract(payload, '$.callId') FROM subagent_events WHERE run_id = ? AND kind = 'tool_result')
     ORDER BY c.seq`,
    run.id,
    run.id,
  )
  for (const [index, call] of open.entries()) {
    appendRunEvent(ctx, run, call.invocation, "tool_result", {
      callId: call.call_id,
      name: call.name,
      output: index === 0 ? output : NOT_STARTED,
      isError: true,
      synthetic: true,
    })
  }
}

export function appendRunEvent(
  ctx: Ctx,
  run: { id: string; session_id: string; mode: Mode },
  invocation: number,
  kind: "task_prompt" | "assistant_msg" | "tool_call" | "tool_result" | "classifier_decision" | "system_notice",
  payload: Record<string, unknown>,
  cost: { tokensIn?: number; tokensOut?: number; usd?: number; alreadyBilled?: boolean } = {},
): void {
  ctx.db.tx(() => {
    const seq = ctx.db.get<{ seq: number }>("SELECT coalesce(max(seq), 0) + 1 AS seq FROM subagent_events WHERE run_id = ?", run.id)!.seq
    const scrubbed = ctx.runtime.scrubbers.get(run.session_id)?.scrub(payload) ?? payload
    ctx.db.run(
      `INSERT INTO subagent_events (run_id, session_id, seq, invocation, mode, kind, payload, tokens_in, tokens_out, usd, created)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      run.id,
      run.session_id,
      seq,
      invocation,
      run.mode,
      kind,
      JSON.stringify(scrubbed),
      cost.tokensIn ?? 0,
      cost.tokensOut ?? 0,
      cost.usd ?? 0,
      nowIso(),
    )
    if (cost.usd && !cost.alreadyBilled) ctx.db.run("UPDATE subagent_runs SET usage_usd = usage_usd + ? WHERE id = ?", cost.usd, run.id)
  })
}

export function forgetResultsOfOthers(ctx: Ctx, sessionId: string, actorId: string): void {
  ctx.db.run(
    "UPDATE subagent_runs SET delivered_at = ? WHERE session_id = ? AND delivered_at IS NULL AND status != 'running' AND actor_user_id IS NOT ?",
    nowIso(),
    sessionId,
    actorId,
  )
}

export function sweepSubagents(
  ctx: Ctx,
  sessionId: string,
  outcome: { status: "cancelled" | "interrupted" | "failed" | "aborted"; error: string },
  opts: { deliverAll?: boolean; tellAgentLater?: boolean } = {},
): number {
  return ctx.db.tx(() => {
    const now = nowIso()
    const running = ctx.db.all<{ id: string; session_id: string; mode: Mode }>(
      "SELECT id, session_id, mode FROM subagent_runs WHERE session_id = ? AND status = 'running'",
      sessionId,
    )
    for (const run of running) closeUnansweredRun(ctx, run, "interrupted")
    ctx.db.run(
      `UPDATE subagent_runs SET status = ?, error = ?, delivered_at = CASE WHEN ? AND execution_mode = 'background' THEN NULL ELSE ? END, finished = ?, updated = ?
       WHERE session_id = ? AND status = 'running'`,
      outcome.status,
      outcome.error,
      opts.tellAgentLater ? 1 : 0,
      now,
      now,
      now,
      sessionId,
    )
    if (opts.deliverAll) ctx.db.run("UPDATE subagent_runs SET delivered_at = ? WHERE session_id = ? AND delivered_at IS NULL", now, sessionId)
    ctx.db.after(() => {
      ctx.runtime.cancelReport(sessionId)
      for (const run of ctx.runtime.subagents.values()) if (run.sessionId === sessionId) run.abort.abort(outcome)
    })
    return running.length
  })
}

function endSession(ctx: Ctx, sessionId: string, status: "done" | "aborted" | "failed", error: string | null, byUserId?: string): boolean {
  return ctx.db.tx(() => {
    const session = getSession(ctx, sessionId)
    if (!session || isTerminal(session.status)) return false
    const now = nowIso()
    const approval = ctx.db.get<ApprovalRow>("SELECT * FROM approvals WHERE session_id = ? AND status = 'pending'", sessionId)
    if (approval) closeApproval(ctx, session, approval, { status: "voided", cancelled: { error, sessionEnded: true, userId: byUserId } })
    closeUnanswered(ctx, session, "interrupted")
    sweepSubagents(
      ctx,
      sessionId,
      { status: status === "done" ? "cancelled" : status, error: error ?? (status === "done" ? "session_closed" : "session_aborted") },
      { deliverAll: true },
    )
    dropPendingMessages(ctx, session.workspace_id, ctx.db.all<PendingMessageRow>("SELECT * FROM pending_messages WHERE session_id = ?", sessionId))
    ctx.db.run("UPDATE sessions SET status = ?, error = ?, closed = ?, updated = ? WHERE id = ?", status, error, now, now, sessionId)
    ctx.db.run("UPDATE schedules SET active_session_id = NULL WHERE active_session_id = ?", sessionId)
    upsertWorkspaceLog(ctx, sessionId)
    ctx.db.after(() => {
      ctx.runtime.owedCompletions.delete(sessionId)
      ctx.runtime.killSession(sessionId)
      if (session.mode === "execution" && session.status === "running") markWorkspaceMutated(ctx, session.workspace_id)
    })
    return true
  })
}

export function dropPendingMessages(ctx: Ctx, workspaceId: string, rows: PendingMessageRow[]): void {
  ctx.db.tx(() => {
    for (const row of rows) ctx.db.run("DELETE FROM pending_messages WHERE id = ?", row.id)
    removeUploads(
      ctx,
      workspaceId,
      rows.flatMap((row) => json<string[]>(row.attachment_ids)),
    )
  })
}

export const completeSession = (ctx: Ctx, sessionId: string) => endSession(ctx, sessionId, "done", null)
export const abortSession = (ctx: Ctx, sessionId: string, error: string | null, byUserId?: string) => endSession(ctx, sessionId, "aborted", error, byUserId)
export const failSession = (ctx: Ctx, sessionId: string, error: string) => endSession(ctx, sessionId, "failed", error)

export function voidApproval(ctx: Ctx, approvalId: string, error: string, itemId?: string): SessionRow | undefined {
  return ctx.db.tx(() => {
    const approval = ctx.db.get<ApprovalRow>("SELECT * FROM approvals WHERE id = ? AND status = 'pending'", approvalId)
    if (!approval) return undefined
    const session = getSession(ctx, approval.session_id)!
    closeApproval(ctx, session, approval, { status: "voided", cancelled: { error, sessionEnded: false, itemId } })
    if (approval.kind === "plan_to_execution" || session.is_scheduled) {
      abortSession(ctx, session.id, error)
    } else {
      const { record } = ctx.db.get<ApprovalRow>("SELECT * FROM approvals WHERE id = ?", approvalId)!
      const why = requestCancelledText({ record: json(record!), usernames: {} }, false)
      closeUnanswered(
        ctx,
        session,
        "voided",
        `This request was cancelled before anyone decided. ${why} If it is still needed, look at the current state and ask again.`,
      )
      ctx.db.run("UPDATE sessions SET status = 'waiting', classifier_consecutive_denies = 0, updated = ? WHERE id = ?", nowIso(), session.id)
      upsertWorkspaceLog(ctx, session.id)
    }
    return getSession(ctx, session.id)
  })
}

export function evictSession(ctx: Ctx, sessionId: string, opts: { closeMcp: boolean }): void {
  ctx.db.tx(() => {
    upsertWorkspaceLog(ctx, sessionId)
    ctx.db.after(() => {
      ctx.runtime.evictSessionVm(sessionId)
      if (opts.closeMcp) ctx.runtime.closeSessionMcp(sessionId)
    })
  })
}
