import { openSync } from "node:fs"

import { capText } from "../../shared/exec.ts"
import type { Ctx } from "../context.ts"
import { recordAccess } from "../core/access.ts"
import { accessibleWorkspace, getLabeled, getUser, isWorkspaceAdmin } from "../core/acl.ts"
import { admitWorkspaceVm } from "../core/disk.ts"
import { upsertWorkspaceLog } from "../core/logs.ts"
import {
  abortSession,
  appendEvent,
  checkTimeLimit,
  closeUnanswered,
  completeSession,
  createSession,
  evictSession,
  getSession,
  isTerminal,
  queueTurn,
  sweepSubagents,
} from "../core/sessions.ts"
import { nameSession } from "../core/titles.ts"
import { budgetAddableToday, capMessage, capReached } from "../core/usage.ts"
import { nowIso } from "../crypto.ts"
import { json } from "../db/index.ts"
import type { PendingMessageRow, SessionRow, UserRow, WorkspaceRow } from "../db/rows.ts"
import { ApiError, conflict, forbidden, invalid, notFound } from "../errors.ts"
import { failureText } from "../llm/index.ts"
import type { Turn } from "../runtime.ts"
import { rollbackToPlan } from "./approvals.ts"
import { bindConnectors } from "./connectors.ts"
import { checkCwd, parseCwd } from "./discovery.ts"
import { currentSnapshot } from "./instructions.ts"
import { addPendingMessage, addUserMessage, assertUploads, type Message } from "./messages.ts"
import { assertMountable } from "./mounts.ts"
import { systemPrompt } from "./prompt.ts"
import { compact, dispatch } from "./run.ts"
import { prepareSkills, startTurn, type Prepared } from "./skills.ts"
import { requireNoSubagents, subagentTools, takeOver } from "./subagents.ts"
import { builtinTools, catalog, toolSchema } from "./tools.ts"
import { blobPath, type ToolResultPayload } from "./transcript.ts"

export type Mounts = { credentialIds: string[]; mcpServerIds: string[] }

const STATUS_HINT: Partial<Record<SessionRow["status"], string>> = {
  running: "The agent is still working. Wait for it to finish or stop it first.",
  queued: "The agent is about to start. Wait for it to finish or stop it first.",
  awaiting_approval: "Decide the pending request first.",
  classifier_halted: "Decide the pending safety check first.",
}

function load(ctx: Ctx, actor: UserRow, id: string): { session: SessionRow; w: WorkspaceRow } {
  const session = getSession(ctx, id)
  if (!session) throw notFound("Session")
  return { session, w: accessibleWorkspace(ctx, actor, session.workspace_id) }
}

function waiting(ctx: Ctx, actor: UserRow, id: string, mode?: SessionRow["mode"]): { session: SessionRow; w: WorkspaceRow } {
  const found = load(ctx, actor, id)
  const { session } = found
  if (isTerminal(session.status)) throw conflict("This session has ended.")
  if (session.is_scheduled) throw conflict("Scheduled runs can't be changed while they run.")
  if (session.status !== "waiting") throw conflict(STATUS_HINT[session.status]!)
  if (mode && session.mode !== mode) throw conflict(mode === "execution" ? "This is only possible in Execution mode." : "This is only possible in Plan mode.")
  return found
}

function assertSpendable(ctx: Ctx, session: SessionRow): void {
  const cap = capReached(ctx, session)
  if (cap) throw new ApiError(409, "limit_reached", capMessage(cap))
}

const isEmpty = (message: Message) => !message.text.trim() && !message.attachmentIds.length

export async function workingFolder(ctx: Ctx, w: WorkspaceRow, input: string | undefined): Promise<string> {
  const cwd = parseCwd(input ?? "")
  if ((await checkCwd(w, ctx.config.instructions, cwd)) === "missing")
    throw new ApiError(404, "not_found", `The folder /workspace/${cwd} doesn't exist in this workspace. Pick another folder or leave it at /workspace.`)
  return cwd
}

export async function startSession(
  ctx: Ctx,
  actor: UserRow,
  workspaceId: string,
  input: Message & Mounts & { entryMode: "plan" | "direct_execution"; cwd?: string },
): Promise<string> {
  if (isEmpty(input)) throw invalid("Type a message to start a session.")
  const first = accessibleWorkspace(ctx, actor, workspaceId)
  await admitWorkspaceVm(ctx, first)
  const cwd = await workingFolder(ctx, first, input.cwd)
  const prepared = await prepareSkills(ctx, first, { session: null, cwd, actor: actor.id, text: input.text })
  return ctx.db.tx(() => {
    const w = accessibleWorkspace(ctx, actor, workspaceId)
    const direct = input.entryMode === "direct_execution"
    if (!direct && (input.credentialIds.length || input.mcpServerIds.length)) throw invalid("Credentials and connectors are chosen when a plan is approved.")
    assertMountable(ctx, w, input.credentialIds, input.mcpServerIds)
    const session = createSession(ctx, { workspace: w, actor, entryMode: input.entryMode, title: input.text.trim() || "New session", cwd })
    assertSpendable(ctx, session)
    ctx.db.run(
      "UPDATE sessions SET approved_credential_ids = ?, approved_mcp_server_ids = ? WHERE id = ?",
      JSON.stringify(input.credentialIds),
      JSON.stringify(input.mcpServerIds),
      session.id,
    )
    assertUploads(ctx, w.id, input.attachmentIds)
    startTurn(ctx, session.id, w, prepared, () => addUserMessage(ctx, getSession(ctx, session.id)!, actor.id, input))
    ctx.db.after(() => void nameSession(ctx, session.id, input.text))
    return session.id
  })
}

const isWorking = (session: SessionRow) => !session.is_scheduled && (session.status === "running" || session.status === "queued")

export async function postMessage(ctx: Ctx, actor: UserRow, id: string, message: Message, stopSubagents = false): Promise<{ movedToBackground: number }> {
  if (isEmpty(message)) throw invalid("Type a message first.")
  const before = load(ctx, actor, id)
  let prepared: Prepared | null = null
  if (!isWorking(before.session)) {
    const { session, w } = waiting(ctx, actor, id)
    await admitWorkspaceVm(ctx, w)
    prepared = await prepareSkills(ctx, w, { session, cwd: session.cwd, actor: actor.id, text: message.text })
  }
  const queued = ctx.db.tx(() => {
    const found = load(ctx, actor, id)
    const { session, w } = isWorking(found.session) ? found : waiting(ctx, actor, id)
    assertSpendable(ctx, session)
    assertUploads(ctx, session.workspace_id, message.attachmentIds)
    if (isWorking(session)) {
      if (session.current_actor_user_id !== actor.id) {
        const driver = (session.current_actor_user_id && getUser(ctx, session.current_actor_user_id)?.username) || "Another member"
        throw conflict(`${driver} is driving this session right now. You can reply once the agent is waiting again.`)
      }
      addPendingMessage(ctx, session, actor.id, message)
      return true
    }
    takeOver(ctx, session, actor, stopSubagents, "Sending a message")
    queueTurn(ctx, id, actor.id)
    startTurn(ctx, id, w, prepared, () => addUserMessage(ctx, getSession(ctx, id)!, actor.id, message))
    return false
  })
  return { movedToBackground: queued ? (ctx.runtime.foregroundBatches.get(id)?.() ?? 0) : 0 }
}

export function takePendingMessage(ctx: Ctx, actor: UserRow, id: string, messageId: string): Message {
  return ctx.db.tx(() => {
    load(ctx, actor, id)
    const row = ctx.db.get<PendingMessageRow>("SELECT * FROM pending_messages WHERE id = ? AND session_id = ?", messageId, id)
    if (!row) throw conflict("This message is no longer waiting: the agent already has it, or it was removed.")
    if (row.user_id !== actor.id) throw forbidden("Only the person who wrote a waiting message can change or remove it.")
    ctx.db.run("DELETE FROM pending_messages WHERE id = ?", messageId)
    return { text: row.text, attachmentIds: json<string[]>(row.attachment_ids) }
  })
}

export function sendPendingNow(ctx: Ctx, actor: UserRow, id: string, messageId: string): { movedToBackground: number } {
  const detach = ctx.db.tx(() => {
    const { session } = load(ctx, actor, id)
    const row = ctx.db.get<PendingMessageRow>("SELECT * FROM pending_messages WHERE id = ? AND session_id = ? AND returned = 0", messageId, id)
    if (!row) throw conflict("This message is no longer waiting: the agent already has it, or it was removed.")
    if (row.user_id !== actor.id) throw forbidden("Only the person who wrote a waiting message can send it now.")
    if (session.status !== "running") throw conflict("The agent hasn't started yet. It reads your message as soon as it starts.")
    const detach = ctx.runtime.foregroundBatches.get(id)
    if (detach) return detach
    assertSpendable(ctx, session)
    closeUnanswered(ctx, session, "interrupted")
    ctx.db.run("UPDATE sessions SET status = 'waiting', updated = ? WHERE id = ?", nowIso(), id)
    ctx.db.run("DELETE FROM pending_messages WHERE id = ?", messageId)
    addUserMessage(ctx, session, actor.id, { text: row.text, attachmentIds: json<string[]>(row.attachment_ids) })
    queueTurn(ctx, id, actor.id)
    ctx.db.after(() => ctx.runtime.turns.get(id)?.abort.abort())
    return null
  })
  return { movedToBackground: detach?.() ?? 0 }
}

export function interruptSession(ctx: Ctx, actor: UserRow, id: string): void {
  ctx.db.tx(() => {
    const { session } = load(ctx, actor, id)
    if (session.is_scheduled) throw conflict("Scheduled runs can't be stopped and continued. Abort the run instead.")
    if (session.status !== "running" && session.status !== "queued") throw conflict("Nothing is running in this session.")
    closeUnanswered(ctx, session, "interrupted")
    ctx.db.run("UPDATE sessions SET status = 'waiting', updated = ? WHERE id = ?", nowIso(), id)
    upsertWorkspaceLog(ctx, id)
    ctx.db.after(() => {
      ctx.runtime.queueReasons.delete(id)
      ctx.runtime.turns.get(id)?.abort.abort()
    })
  })
}

export function closeSession(ctx: Ctx, actor: UserRow, id: string, stopSubagents = false): void {
  ctx.db.tx(() => {
    const { session } = waiting(ctx, actor, id)
    requireNoSubagents(ctx, session, stopSubagents, "Closing the session")
    completeSession(ctx, id)
  })
}

export function abortByUser(ctx: Ctx, actor: UserRow, id: string): void {
  ctx.db.tx(() => {
    const { session } = load(ctx, actor, id)
    if (isTerminal(session.status)) throw conflict("This session has already ended.")
    abortSession(ctx, id, null)
  })
}

export function renameSession(ctx: Ctx, actor: UserRow, id: string, title: string): void {
  ctx.db.tx(() => {
    load(ctx, actor, id)
    ctx.db.run("UPDATE sessions SET title = ? WHERE id = ?", title.trim(), id)
    ctx.runtime.untitled.delete(id)
  })
}

export async function enterExecution(ctx: Ctx, actor: UserRow, id: string, input: Mounts & { text: string }, stopSubagents = false): Promise<void> {
  const prompt = input.text.trim()
  let prepared: Prepared | null = null
  if (prompt) {
    const { session, w } = waiting(ctx, actor, id, "plan")
    await admitWorkspaceVm(ctx, w)
    prepared = await prepareSkills(ctx, w, { session, cwd: session.cwd, actor: actor.id, text: prompt })
  }
  ctx.db.tx(() => {
    const { session, w } = waiting(ctx, actor, id, "plan")
    const marks = ctx.db.all<{ source_kind: string; source_ref: string }>(
      "SELECT source_kind, source_ref FROM session_accesses WHERE session_id = ? AND (confidentiality = 'PRIVATE' OR integrity = 'TAINTED')",
      id,
    )
    if (marks.some((mark) => mark.source_kind !== "rollback" || mark.source_ref !== "privileged")) {
      throw conflict("This session has read private or untrusted content, so Execution needs an approved plan. Ask the agent to submit one.")
    }
    if (marks.length) {
      throw conflict(
        "This session already worked in Execution with credentials, connectors or internal network access, so going back needs an approved plan. Ask the agent to submit one.",
      )
    }
    assertMountable(ctx, w, input.credentialIds, input.mcpServerIds)
    if (prompt) assertSpendable(ctx, session)
    requireNoSubagents(ctx, session, stopSubagents, "Switching to Execution mode")
    sweepSubagents(ctx, id, { status: "cancelled", error: "mode_changed" })
    ctx.db.run(
      "UPDATE sessions SET mode = 'execution', approved_credential_ids = ?, approved_mcp_server_ids = ?, classifier_consecutive_denies = 0 WHERE id = ?",
      JSON.stringify(input.credentialIds),
      JSON.stringify(input.mcpServerIds),
      id,
    )
    takeOver(ctx, session, actor, true, "Switching to Execution mode")
    const live = getSession(ctx, id)!
    appendEvent(ctx, live, "mode_transition", { from: "plan", to: "execution", phaseReset: false, userId: actor.id })
    evictSession(ctx, id, { closeMcp: false })
    ctx.db.after(() => ctx.runtime.clearWebCache(id))
    if (prompt) {
      queueTurn(ctx, id, actor.id)
      startTurn(ctx, id, w, prepared, () => addUserMessage(ctx, getSession(ctx, id)!, actor.id, { text: prompt, attachmentIds: [] }))
    } else {
      ctx.db.after(() => bindConnectors(ctx, live, w))
    }
  })
}

export function addCredential(ctx: Ctx, actor: UserRow, id: string, credentialId: string, stopSubagents = false): void {
  ctx.db.tx(() => {
    const { session, w } = waiting(ctx, actor, id, "execution")
    const mounted = json<string[]>(session.approved_credential_ids)
    if (!getLabeled(ctx, "credential", credentialId)) throw notFound("Credential")
    if (mounted.includes(credentialId)) throw conflict("That credential is already available to this session.")
    assertMountable(ctx, w, [...mounted, credentialId], [])
    takeOver(ctx, session, actor, stopSubagents, "Adding a credential")
    ctx.db.run("UPDATE sessions SET approved_credential_ids = ? WHERE id = ?", JSON.stringify([...mounted, credentialId]), id)
    appendEvent(ctx, session, "system_notice", {
      text: `Credential "${getLabeled(ctx, "credential", credentialId)!.name}" is now available.`,
      userId: actor.id,
    })
  })
}

export function addMcpServer(ctx: Ctx, actor: UserRow, id: string, mcpServerId: string, stopSubagents = false): void {
  ctx.db.tx(() => {
    const { session, w } = waiting(ctx, actor, id, "execution")
    const mounted = json<string[]>(session.approved_mcp_server_ids)
    if (!getLabeled(ctx, "mcp_server", mcpServerId)) throw notFound("Connector")
    if (mounted.includes(mcpServerId)) throw conflict("That connector is already connected to this session.")
    assertMountable(ctx, w, [], [mcpServerId])
    takeOver(ctx, session, actor, stopSubagents, "Adding a connector")
    ctx.db.run("UPDATE sessions SET approved_mcp_server_ids = ? WHERE id = ?", JSON.stringify([...mounted, mcpServerId]), id)
    const name = getLabeled(ctx, "mcp_server", mcpServerId)!.name
    appendEvent(ctx, session, "system_notice", {
      text: `Connector "${name}" is now connected.`,
      forModel: `Connector "${name}" is now connected. Its tools are named mcp__${name}__<tool>.`,
      userId: actor.id,
    })
    ctx.db.after(() => bindConnectors(ctx, getSession(ctx, id)!, w))
  })
}

export function rollbackByUser(ctx: Ctx, actor: UserRow, id: string, stopSubagents = false): void {
  ctx.db.tx(() => {
    const { session } = waiting(ctx, actor, id, "execution")
    requireNoSubagents(ctx, session, stopSubagents, "Going back to Plan mode")
    rollbackToPlan(ctx, session, { userId: actor.id })
    takeOver(ctx, session, actor, true, "Going back to Plan mode")
  })
}

export async function compactByUser(ctx: Ctx, actor: UserRow, id: string, stopSubagents = false): Promise<void> {
  const { session, w } = waiting(ctx, actor, id)
  assertSpendable(ctx, session)
  const { turns } = ctx.runtime
  if (turns.has(id)) throw conflict("The agent is busy. Try again in a moment.")
  const turn: Turn = { abort: new AbortController(), again: false }
  turns.set(id, turn)
  const lastSeq = () => ctx.db.get<{ seq: number | null }>("SELECT max(seq) AS seq FROM session_events WHERE session_id = ?", id)!.seq
  const before = lastSeq()
  const still = () => {
    const live = getSession(ctx, id)
    return !turn.abort.signal.aborted && live?.status === "waiting" && lastSeq() === before ? live : null
  }
  const work = (async () => {
    ctx.db.tx(() => takeOver(ctx, session, actor, stopSubagents, "Summarizing the conversation"))
    const existing = currentSnapshot(ctx, id)?.snapshot ?? null
    const snapshot =
      existing && existing.actorUserId !== actor.id
        ? { ...existing, userInstructions: "", skills: existing.skills.filter((skill) => skill.source !== "personal") }
        : existing
    const tools = [...builtinTools(ctx, session, snapshot), ...subagentTools(ctx)]
    const names = new Set(tools.map((tool) => tool.name))
    const done = await compact(ctx, session, w, {
      system: systemPrompt(session, w, catalog(ctx, w), ctx.config.web.base_domain, snapshot, names.has("web_search")),
      schema: toolSchema(tools),
      names,
      signal: turn.abort.signal,
      trigger: "manual",
      still,
    })
    if (!done) {
      if (turn.abort.signal.aborted) throw conflict("The session was stopped while the earlier conversation was being summarized.")
      const cap = capReached(ctx, getSession(ctx, id) ?? session)
      if (cap) throw new ApiError(409, "limit_reached", `The earlier conversation could not be summarized. ${capMessage(cap)}`)
      if (!still()) throw conflict("The earlier conversation could not be summarized because the session changed. Try again.")
      throw new ApiError(502, "llm_error", "The model did not return a summary of the earlier conversation. Try again.")
    }
  })()
  turn.done = work.then(
    () => {},
    () => {},
  )
  try {
    await work
  } catch (error) {
    if (error instanceof ApiError) throw error
    if (turn.abort.signal.aborted) throw conflict("The session was stopped while the earlier conversation was being summarized.")
    throw new ApiError(502, "llm_error", `The model request failed: ${failureText(error)}`)
  } finally {
    turns.delete(id)
    if (turn.again) dispatch(ctx, id)
    if (ctx.runtime.queueReasons.size) ctx.runtime.slotFreed()
  }
}

export function setTimeLimit(ctx: Ctx, actor: UserRow, id: string, minutes: number | null): void {
  ctx.db.tx(() => {
    const { session } = load(ctx, actor, id)
    if (isTerminal(session.status)) throw conflict("This session has ended.")
    if (session.is_scheduled) throw conflict("A scheduled run keeps the time limit of its schedule. Change it on the schedule for the next run.")
    ctx.db.run("UPDATE sessions SET max_runtime_min = ?, updated = ? WHERE id = ?", checkTimeLimit(minutes), nowIso(), id)
    ctx.db.after(() => ctx.runtime.turns.get(id)?.armTimeLimit?.())
  })
}

export function extendSession(ctx: Ctx, actor: UserRow, id: string, budgetUsd: number): void {
  ctx.db.tx(() => {
    const { session, w } = load(ctx, actor, id)
    if (isTerminal(session.status)) throw conflict("This session has already ended.")
    if (session.is_scheduled && !isWorkspaceAdmin(ctx, actor.id, w)) throw forbidden("Only a Workspace Admin can add budget to a scheduled run.")
    const cents = Math.round(budgetUsd * 100)
    if (!cents) throw invalid("Enter an amount of at least $0.01.")
    const headroom = Math.round(budgetAddableToday(ctx, w) * 100)
    if (headroom <= 0)
      throw new ApiError(
        409,
        "limit_reached",
        "Today's spending limit has been reached, so no budget can be added until it resets at 00:00 UTC or an admin raises the limit.",
      )
    if (cents > headroom) throw invalid(`At most $${(headroom / 100).toFixed(2)} can be added today.`)
    ctx.db.run("UPDATE sessions SET budget_usd = budget_usd + ?, updated = ? WHERE id = ?", cents / 100, nowIso(), session.id)
  })
}

const FOLLOW_UP_BYTES = 16 * 1024

export function followUp(ctx: Ctx, actor: UserRow, id: string): string {
  return ctx.db.tx(() => {
    const { session: source, w } = load(ctx, actor, id)
    if (!source.is_scheduled) throw conflict("Only scheduled runs can be followed up this way.")
    if (!isTerminal(source.status)) throw conflict("The run is still going. Wait for it to finish or abort it first.")
    const existing = ctx.db
      .all<{ id: string; status: string }>(
        `SELECT s.id, s.status FROM sessions s JOIN session_events e ON e.session_id = s.id
         WHERE s.workspace_id = ? AND s.initiator_user_id = ? AND e.kind = 'system_notice' AND json_extract(e.payload, '$.followUpOf') = ?
         ORDER BY s.created DESC`,
        w.id,
        actor.id,
        source.id,
      )
      .find((session) => !isTerminal(session.status))
    if (existing) return existing.id
    const session = createSession(ctx, { workspace: w, actor, entryMode: "plan", title: `Follow-up: ${source.title}`, status: "waiting" })
    const logs = ctx.db.get<{ id: string }>("SELECT id FROM data_sources WHERE owner_workspace_id = ?", w.id)
    const log = ctx.db.get<{ body: string }>("SELECT body FROM data_source_documents WHERE data_source_id = ? AND doc_id = ?", logs?.id ?? null, source.id)
    const flagged = !!ctx.db.get("SELECT 1 FROM session_accesses WHERE session_id = ? AND pi_flagged = 1", source.id)
    const summary = capText(log?.body ?? `Scheduled run "${source.title}" ended as ${source.status}.`, 0, FOLLOW_UP_BYTES)
    appendEvent(ctx, session, "system_notice", { text: summary, followUpOf: source.id, piFlagged: flagged })
    ctx.db.run(
      `INSERT INTO session_accesses (session_id, source_kind, source_ref, confidentiality, integrity, pi_flagged, first_seen)
       SELECT ?, source_kind, source_ref, confidentiality, integrity, pi_flagged, ? FROM session_accesses WHERE session_id = ?`,
      session.id,
      nowIso(),
      source.id,
    )
    if (logs) recordAccess(ctx, session.id, { kind: "data_source", ref: logs.id, confidentiality: "PRIVATE", integrity: "TAINTED", piFlagged: flagged })
    return session.id
  })
}

export function openBlob(ctx: Ctx, actor: UserRow, id: string, blobId: string): { fd: number; type: string } {
  load(ctx, actor, id)
  const event = ctx.db.get<{ payload: string }>(
    `SELECT payload FROM session_events WHERE session_id = ? AND kind = 'tool_result' AND json_extract(payload, '$.image.blobId') = ?
     UNION ALL SELECT payload FROM subagent_events WHERE session_id = ? AND kind = 'tool_result' AND json_extract(payload, '$.image.blobId') = ?`,
    id,
    blobId,
    id,
    blobId,
  )
  const image = event && (JSON.parse(event.payload) as ToolResultPayload).image
  if (!image) throw notFound("Image")
  try {
    return {
      fd: openSync(blobPath(ctx, id, image.blobId), "r"),
      type: /^image\/(png|jpeg|gif|webp)$/.test(image.mimeType) ? image.mimeType : "application/octet-stream",
    }
  } catch {
    throw notFound("Image")
  }
}
