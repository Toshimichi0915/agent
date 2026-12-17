import type { Ctx } from "../context.ts"
import { getWorkspace } from "../core/acl.ts"
import { emit } from "../core/notify.ts"
import { abortSession, appendEvent, getSession, sweepSubagents } from "../core/sessions.ts"
import { capReached, spend, type Cap, type Cost } from "../core/usage.ts"
import type { SessionRow, WorkspaceRow } from "../db/rows.ts"
import { serviceRestartNeedsCheck } from "../services/services.ts"
import { webRestartNeedsCheck } from "../web/sites.ts"
import { openApproval } from "./approvals.ts"
import { classify, cleanIntent, CONSECUTIVE_DENY_LIMIT, DENIAL, gateFor, safetyReasons, urlGiven } from "./classifier.ts"

const NO_INTENT_FETCH =
  "Until a person has written in this session, a page can only be opened if its exact address appeared in a public message or in public content read earlier in this session. Use such an address, or end your turn and ask a person to reply here."
const CAPPED = "Stopped because the safety check has blocked as many actions in this session as it allows."
const NO_INTENT_SEARCH = "Web search becomes available once a person has sent a message in this session."

export type Gated = "run" | "stopped" | { cap: Cap } | { failed: string } | { halt: string } | { text: string; isError: true; refused: true }
export type ChildGate = { runId: string; record(payload: Record<string, unknown>, cost: Cost): void }

const refuse = (text: string): Gated => ({ text, isError: true, refused: true })

export type GatedCall = { id: string; name: string; input: unknown }

function restartNeedsCheck(ctx: Ctx, w: WorkspaceRow, call: GatedCall): boolean {
  if (call.name === "web_restart") return webRestartNeedsCheck(ctx, w.id, call.input)
  return call.name === "service_restart" && serviceRestartNeedsCheck(ctx, getWorkspace(ctx, w.id) ?? w)
}

export async function gate(
  ctx: Ctx,
  session: SessionRow,
  w: WorkspaceRow,
  call: GatedCall,
  signal: AbortSignal,
  still: () => SessionRow | null,
  child?: ChildGate,
): Promise<Gated> {
  const kind = gateFor(session, call.name)
  if (!kind) return "run"
  const needed = () => safetyReasons(ctx, session, getWorkspace(ctx, w.id) ?? w).length > 0
  if (kind === "A") {
    const personWrote = cleanIntent(ctx, session)
    if (personWrote && !needed()) return "run"
    if (call.name === "web_fetch" && urlGiven(ctx, session, String((call.input as { url?: unknown } | null)?.url))) return "run"
    if (!personWrote) return refuse(call.name === "web_fetch" ? NO_INTENT_FETCH : NO_INTENT_SEARCH)
  } else if (!needed() && !restartNeedsCheck(ctx, w, call)) return "run"

  const cap = capReached(ctx, getSession(ctx, session.id) ?? session)
  if (cap) return { cap }
  const verdict = await classify(ctx, session, kind, { callId: call.id, name: call.name, args: call.input }, signal)
  spend(ctx, session, verdict.cost)
  if (verdict.aborted) return "stopped"
  if (verdict.failed) return { failed: verdict.failed }
  return ctx.db.tx((): Gated => {
    const live = still()
    if (!live) return "stopped"
    const decision = { callId: call.id, name: call.name, gate: kind, stage: verdict.stage, allowed: verdict.allowed, reasoning: verdict.reasoning }
    if (child) return childVerdict(ctx, live, child, decision, verdict.cost)
    appendEvent(ctx, live, "classifier_decision", decision, verdict.cost)
    if (verdict.allowed) {
      ctx.db.run("UPDATE sessions SET classifier_consecutive_denies = 0 WHERE id = ?", live.id)
      return "run"
    }
    ctx.db.run(
      "UPDATE sessions SET classifier_consecutive_denies = classifier_consecutive_denies + 1, classifier_total_denies = classifier_total_denies + 1 WHERE id = ?",
      live.id,
    )
    if (live.classifier_consecutive_denies + 1 < CONSECUTIVE_DENY_LIMIT && live.classifier_total_denies + 1 < live.classifier_deny_cap) return refuse(DENIAL)
    if (live.is_scheduled) {
      if (abortSession(ctx, live.id, "classifier_halted")) emit(ctx, "session_failed", { workspaceId: live.workspace_id, sessionId: live.id })
      return "stopped"
    }
    sweepSubagents(ctx, live.id, { status: "interrupted", error: "parent_classifier_halted" }, { tellAgentLater: true })
    openApproval(ctx, live, "classifier_override", { callId: call.id, toolName: call.name, args: call.input, reason: verdict.reasoning })
    return "stopped"
  })
}

function childVerdict(ctx: Ctx, live: SessionRow, child: ChildGate, decision: { allowed: boolean; reasoning: string }, cost: Cost): Gated {
  child.record(decision, cost)
  if (decision.allowed) {
    ctx.db.run("UPDATE subagent_runs SET classifier_consecutive_denies = 0 WHERE id = ?", child.runId)
    return "run"
  }
  ctx.db.run("UPDATE subagent_runs SET classifier_consecutive_denies = classifier_consecutive_denies + 1 WHERE id = ?", child.runId)
  ctx.db.run("UPDATE sessions SET classifier_total_denies = classifier_total_denies + 1 WHERE id = ?", live.id)
  const streak = ctx.db.get<{ n: number }>("SELECT classifier_consecutive_denies AS n FROM subagent_runs WHERE id = ?", child.runId)?.n ?? 0
  const capped = live.classifier_total_denies + 1 >= live.classifier_deny_cap
  if (streak < CONSECUTIVE_DENY_LIMIT && !capped) return refuse(DENIAL)
  if (!live.is_scheduled) {
    if (capped)
      ctx.db.after(() => {
        for (const [id, run] of ctx.runtime.subagents)
          if (run.sessionId === live.id && id !== child.runId) run.abort.abort({ status: "halted", error: "classifier_halted", summary: CAPPED })
      })
    return { halt: decision.reasoning }
  }
  if (abortSession(ctx, live.id, "classifier_halted")) emit(ctx, "session_failed", { workspaceId: live.workspace_id, sessionId: live.id })
  return "stopped"
}

export function allowedOnce(ctx: Ctx, sessionId: string): GatedCall | null {
  const row = ctx.db.get<{ payload: string }>(
    `SELECT d.payload FROM session_events d
     WHERE d.session_id = ? AND d.kind = 'classifier_decision' AND json_extract(d.payload, '$.override') = 'allow_once'
       AND NOT EXISTS (
         SELECT 1 FROM session_events r
         WHERE r.session_id = d.session_id AND r.kind = 'tool_result' AND json_extract(r.payload, '$.callId') = json_extract(d.payload, '$.callId')
       )
     ORDER BY d.seq DESC LIMIT 1`,
    sessionId,
  )
  if (!row) return null
  const payload = JSON.parse(row.payload) as { callId: string; name: string; args: unknown }
  return { id: payload.callId, name: payload.name, input: payload.args }
}
