import { capSplit } from "../../shared/exec.ts"
import type { SkillInvocation } from "../../shared/model.ts"
import { errorText, toolSummary } from "../../shared/wording.ts"
import type { Ctx } from "../context.ts"
import { nowIso } from "../crypto.ts"
import type { SessionRow } from "../db/rows.ts"
import { fitBody, syncDocumentSearchIndexInTx } from "./data-sources.ts"
import { computeSearchHash, normalizeDocTs } from "./search-text.ts"

type EventRow = { kind: string; payload: string }

const MESSAGE_CHARS = 4000
const CHECK_SNIPPET_BYTES = 2048

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text)

type Result = { output?: string; isError?: boolean; synthetic?: boolean; refused?: boolean }

function action(name: string, args: unknown, result: Result | undefined, blocked: boolean): string {
  const unrun = blocked || result?.refused || (result?.synthetic && result.output !== "interrupted")
  const { verb, target } = toolSummary(name, args, unrun ? "tried" : "done")
  const note = blocked
    ? " (blocked by the safety check)"
    : unrun
      ? " (not run)"
      : result?.synthetic
        ? " (stopped; it may be partly done)"
        : result?.isError
          ? " (failed)"
          : ""
  return `Action: ${verb} ${clip(target, 200)}`.trimEnd() + note
}

export function buildSessionSummary(session: SessionRow, events: EventRow[]): string {
  const lines = [`Status: ${session.status}${session.error ? `, because ${errorText(session.error)}` : ""}`, `Mode: ${session.mode}`]
  if (session.schedule_prompt) lines.push("", "Scheduled prompt:", session.schedule_prompt)
  if (session.approved_plan_md) lines.push("", "Approved plan:", session.approved_plan_md)
  const parsed = events.map((event) => ({ kind: event.kind, payload: JSON.parse(event.payload) as Record<string, unknown> }))
  const results = new Map<unknown, Result>()
  const blocked = new Map<unknown, boolean>()
  for (const { kind, payload } of parsed) {
    if (kind === "tool_result") results.set(payload.callId, payload)
    else if (kind === "classifier_decision") blocked.set(payload.callId, payload.allowed === false)
  }
  for (const { kind, payload } of parsed) {
    if (kind === "user_msg" || kind === "trigger_msg") lines.push("", `User: ${clip(String(payload.text ?? ""), MESSAGE_CHARS)}`)
    else if (kind === "skill_invocation") {
      const skill = payload.skill as SkillInvocation
      lines.push(`Skill: /${skill.handle}${skill.path ? ` (${skill.path})` : " (personal)"}`)
    } else if (kind === "system_notice" && payload.subtype === "schedule_check_output")
      lines.push(
        "",
        `Started by a check: ${(payload.check as { result?: string } | undefined)?.result ?? "found something"}`,
        capSplit(String(payload.text ?? ""), CHECK_SNIPPET_BYTES / 2, CHECK_SNIPPET_BYTES / 2),
      )
    else if (kind === "system_notice" && payload.subtype === "subagent_results" && Array.isArray(payload.results)) {
      for (const entry of payload.results as { agent?: string; description?: string; status?: string; summary?: string }[]) {
        const label = `${entry.agent ?? "subagent"}: ${clip(String(entry.description ?? ""), 120)} (${entry.status ?? "done"})`
        const summary = entry.summary ? `\n${clip(String(entry.summary), 1000)}` : ""
        lines.push("", `Subagent ${label}${summary}`)
      }
    } else if (kind === "assistant_msg" && payload.text) lines.push("", `Agent: ${clip(String(payload.text), MESSAGE_CHARS)}`)
    else if (kind === "tool_call") {
      const name = String(payload.name)
      if (name === "data_source_search" || name === "dof_search") continue
      lines.push(...(lines.at(-1)!.startsWith("Action: ") ? [] : [""]), action(name, payload.args, results.get(payload.callId), !!blocked.get(payload.callId)))
    }
  }
  return lines.join("\n")
}

export function retitleSession(ctx: Ctx, sessionId: string, title: string): void {
  ctx.db.tx(() => {
    ctx.db.run("UPDATE sessions SET title = ? WHERE id = ?", title, sessionId)
    const logged = ctx.db.get(
      `SELECT 1 FROM sessions s JOIN data_sources l ON l.owner_workspace_id = s.workspace_id
       JOIN data_source_documents d ON d.data_source_id = l.id AND d.doc_id = s.id WHERE s.id = ?`,
      sessionId,
    )
    if (logged) upsertWorkspaceLog(ctx, sessionId)
  })
}

export function upsertWorkspaceLog(ctx: Ctx, sessionId: string): void {
  ctx.db.tx(() => {
    const session = ctx.db.get<SessionRow>("SELECT * FROM sessions WHERE id = ?", sessionId)
    if (!session) return
    const dataSource = ctx.db.get<{ id: string }>("SELECT id FROM data_sources WHERE owner_workspace_id = ?", session.workspace_id)
    if (!dataSource) return
    const events = ctx.db.all<EventRow>(
      "SELECT kind, payload FROM session_events WHERE session_id = ? AND kind IN ('user_msg', 'trigger_msg', 'skill_invocation', 'assistant_msg', 'tool_call', 'tool_result', 'classifier_decision', 'system_notice') ORDER BY seq",
      sessionId,
    )
    const body = fitBody(buildSessionSummary(session, events))
    const title = session.title
    const ts = normalizeDocTs(session.created, "lenient") || session.created
    const existing = ctx.db.get<{ id: number; search_hash: string | null; chunks_dirty: number }>(
      "SELECT id, search_hash, chunks_dirty FROM data_source_documents WHERE data_source_id = ? AND doc_id = ?",
      dataSource.id,
      session.id,
    )
    const row = ctx.db.get<{ id: number }>(
      `INSERT INTO data_source_documents (data_source_id, doc_id, title, author, ts, integrity, body, metadata, updated)
       VALUES (?, ?, ?, '', ?, 'TAINTED', ?, ?, ?)
       ON CONFLICT(data_source_id, doc_id) DO UPDATE SET title = excluded.title, ts = excluded.ts, body = excluded.body, metadata = excluded.metadata, updated = excluded.updated
       RETURNING id`,
      dataSource.id,
      session.id,
      title,
      ts,
      body,
      JSON.stringify({ status: session.status, mode: session.mode, scheduled: !!session.is_scheduled }),
      nowIso(),
    )!
    const searchHash = computeSearchHash(title, "", body)
    syncDocumentSearchIndexInTx(ctx, {
      docRowid: row.id,
      dataSourceId: dataSource.id,
      isWorkspaceLogs: true,
      title,
      author: "",
      body,
      searchHash,
      existingSearchHash: existing?.search_hash ?? null,
      existingChunksDirty: existing?.chunks_dirty ?? 1,
      deferLargeCjk: true,
    })
  })
}
