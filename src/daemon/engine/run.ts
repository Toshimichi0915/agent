import { mkdirSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

import { capText } from "../../shared/exec.ts"
import type { EventType, InstructionFile } from "../../shared/model.ts"
import { cwdGoneText } from "../../shared/wording.ts"
import type { Ctx } from "../context.ts"
import { sessionAuthorized } from "../core/access.ts"
import { getWorkspace } from "../core/acl.ts"
import { upsertWorkspaceLog } from "../core/logs.ts"
import { emit } from "../core/notify.ts"
import {
  abortSession,
  appendEvent,
  closeUnanswered,
  completeSession,
  evictSession,
  failSession,
  getSession,
  isTerminal,
  markWorkspaceMutated,
  NOT_STARTED,
  sweepSubagents,
  timeLimitMin,
} from "../core/sessions.ts"
import { capMessage, capReached, spend, utcDay } from "../core/usage.ts"
import { NOT_SHOWN, visionImage } from "../core/vision.ts"
import { newId, nowIso } from "../crypto.ts"
import { json } from "../db/index.ts"
import type { SessionRow, SessionStatus, WorkspaceRow } from "../db/rows.ts"
import { ApiError } from "../errors.ts"
import { failureText, type LlmMessage, type LlmReply, type LlmTextBlock, type LlmTool, type LlmToolResultBlock, type LlmToolUseBlock } from "../llm/index.ts"
import type { Turn } from "../runtime.ts"
import { connectorTools } from "./connectors.ts"
import { checkCwd, scanWorkspace } from "./discovery.ts"
import { allowedOnce, gate, type GatedCall } from "./gates.ts"
import { attachedInstructions, currentSnapshot, phaseStart, snapshotNeeded, takeSnapshot } from "./instructions.ts"
import { deliverPending, hasPending } from "./messages.ts"
import { COMPACTION_REQUEST, systemPrompt } from "./prompt.ts"
import { tickSchedules } from "./schedules.ts"
import { hideSecretsOf, scrubberOf } from "./scrub.ts"
import { batchReady, deliverInbox, hasInbox, subagentTools, waitForSubagent, withActiveFooter } from "./subagents.ts"
import { builtinTools, catalog, toolSchema, type ToolResult } from "./tools.ts"
import {
  blobPath,
  buildMessages,
  contextWindow,
  estimateTokens,
  retireOldImages,
  shorten,
  stripOpaque,
  TOO_LONG,
  toolResultBlock,
  type ToolResultPayload,
} from "./transcript.ts"
import { acquireVm, BootCancelled, evictStalePlanVm, guestFor, SecretSyncFailed, sweepIdleVms, type ReadyVm } from "./vms.ts"

const SWEEP_MS = 30_000
const TIME_LIMIT =
  "The time limit was reached, so the agent was stopped. Send a message to let it continue, or give the session more time with Change time limit in the Session actions menu."
const COMPACT_AT = 0.8
const SLOT_WAIT = "waiting for VM slot"
const SKIPPED =
  "Not run: the turn paused at an earlier call in this reply to wait for a person, so this call never started. Call it again if you still need it."
const SYNC_FAILED = "The session's credentials could not be delivered to its sandbox, so the agent was stopped. Send a message to try again."
const CUT_OFF = "The agent's reply reached the output limit and was cut off. It carries on from there in smaller steps."

type Schema = LlmTool[]
type Halt = { error: string; notice?: string; event?: EventType; unrun?: true; explains?: true }

function holds(ctx: Ctx, id: string, turn: Turn, statuses: SessionStatus[]): SessionRow | null {
  if (turn.abort.signal.aborted || ctx.runtime.turns.get(id) !== turn) return null
  const session = getSession(ctx, id)
  return session && statuses.includes(session.status) ? session : null
}

function halt(ctx: Ctx, id: string, turn: Turn, outcome: Halt): void {
  ctx.db.tx(() => {
    const session = holds(ctx, id, turn, ["running", "queued"])
    if (!session) return
    const target = { workspaceId: session.workspace_id, sessionId: id }
    if (session.is_scheduled) {
      if (outcome.notice && outcome.explains) appendEvent(ctx, session, "system_notice", { text: outcome.notice })
      if (failSession(ctx, id, outcome.error)) emit(ctx, outcome.event ?? "session_failed", target)
      return
    }
    closeUnanswered(ctx, session, outcome.unrun ? NOT_STARTED : "interrupted")
    if (outcome.error === "max_runtime") sweepSubagents(ctx, id, { status: "interrupted", error: "max_runtime" }, { tellAgentLater: true })
    const limit = outcome.error === "budget_usd" ? { limit: outcome.error } : {}
    if (outcome.notice) appendEvent(ctx, session, "system_notice", { text: outcome.notice, ...limit })
    ctx.db.run("UPDATE sessions SET status = 'waiting', updated = ? WHERE id = ?", nowIso(), id)
    upsertWorkspaceLog(ctx, id)
    ctx.runtime.owedCompletions.delete(id)
    emit(ctx, outcome.event ?? "turn_completed", target)
  })
}

function finish(ctx: Ctx, id: string, turn: Turn): void {
  ctx.db.tx(() => {
    const session = holds(ctx, id, turn, ["running"])
    if (!session) return
    const target = { workspaceId: session.workspace_id, sessionId: id }
    if (session.is_scheduled) {
      completeSession(ctx, id)
      emit(ctx, "session_completed", target)
      return
    }
    ctx.db.run("UPDATE sessions SET status = 'waiting', updated = ? WHERE id = ?", nowIso(), id)
    upsertWorkspaceLog(ctx, id)
    if (ctx.runtime.activeSubagents(id, true)) return void ctx.runtime.owedCompletions.add(id)
    ctx.runtime.owedCompletions.delete(id)
    emit(ctx, "turn_completed", target)
  })
}

const replyText = (reply: LlmReply) => reply.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("")
const replyCost = (reply: LlmReply) => ({ tokensIn: reply.tokensIn, tokensOut: reply.tokensOut, usd: reply.usd })

export type Compaction = {
  system: string
  schema: Schema
  names: ReadonlySet<string>
  signal?: AbortSignal
  trigger: "auto" | "manual"
  still(): SessionRow | null
  messages?: LlmMessage[]
  cachedMessages?: number
  estimatedTokens?: number
  overflowed?: boolean
}

export async function compact(ctx: Ctx, session: SessionRow, w: WorkspaceRow, opts: Compaction): Promise<boolean> {
  const historyBase = opts.messages ? structuredClone(opts.messages) : buildMessages(ctx, session, w, opts.names)
  const requestTokens = estimateTokens(COMPACTION_REQUEST)
  const window = contextWindow(ctx, w.id)
  const overhead = estimateTokens([opts.system, opts.schema])
  const fullTokens = estimateTokens(historyBase) + requestTokens
  const est = opts.estimatedTokens ?? overhead + fullTokens
  let budget = opts.overflowed
    ? Math.min(COMPACT_AT * window - overhead, Math.floor(fullTokens * 0.5))
    : est >= 0.95 * window
      ? COMPACT_AT * window - overhead
      : Infinity
  let mustStrip = !!opts.overflowed
  let mustStripAll = false

  const ask = async (toolChoice?: "none"): Promise<LlmReply> => {
    let lastTokens = Infinity
    let lastStripped = false
    let lastStrippedAll = false
    let lastError: Error | undefined
    for (let attempt = 0; attempt < 5; attempt++) {
      const messages = structuredClone(historyBase)
      let strippedAll = mustStripAll
      let stripped = mustStrip || attempt > 0 ? stripOpaque(messages, strippedAll) : false
      let edited = false
      if (Number.isFinite(budget)) {
        const historyBudget = Math.max(0, budget - requestTokens)
        for (let cap = 16 * 1024; cap >= 256 && estimateTokens(messages) > historyBudget; cap /= 4) {
          if (shorten(messages, cap)) edited = true
        }
      }
      if (edited && stripOpaque(messages, strippedAll)) stripped = true
      const request: LlmTextBlock = { type: "text", text: COMPACTION_REQUEST }
      const last = messages.at(-1)!
      if (last.role === "user") last.content.push(request)
      else messages.push({ role: "user", content: [request] })
      const tokens = estimateTokens(messages)
      if (attempt > 0 && tokens >= lastTokens && (!stripped || lastStripped)) {
        if (!lastStrippedAll && stripOpaque(messages, true)) {
          stripped = true
          strippedAll = true
        } else {
          throw lastError!
        }
      }
      if (stripped) mustStrip = true
      if (strippedAll) mustStripAll = true
      const cacheUpTo = edited || mustStrip || toolChoice ? 0 : (opts.cachedMessages ?? 0)
      try {
        return await ctx.llm({
          role: "agent",
          workspaceId: w.id,
          system: opts.system,
          messages,
          cacheKey: `hortus:agent:${session.id}`,
          cacheUpTo,
          signal: opts.signal,
          ...(opts.schema.length ? { tools: opts.schema, ...(toolChoice ? { toolChoice } : {}) } : {}),
        })
      } catch (error) {
        if (!(error instanceof Error) || !TOO_LONG.test(error.message) || attempt === 4) throw error
        lastError = error
        lastTokens = tokens
        lastStripped = stripped
        lastStrippedAll = strippedAll
        budget = Math.min(Number.isFinite(budget) ? budget / 2 : COMPACT_AT * window - overhead, Math.floor(tokens * 0.5))
      }
    }
    throw lastError!
  }

  let reply = await ask()
  const totalCost = replyCost(reply)
  spend(ctx, session, totalCost)
  const hasToolUse = reply.content.some((block) => block.type === "tool_use")
  if (hasToolUse || !replyText(reply).trim()) {
    const live = opts.still()
    if (!opts.schema.length || opts.signal?.aborted || !live || capReached(ctx, getSession(ctx, session.id) ?? live)) return false
    const retry = await ask("none")
    const retryCost = replyCost(retry)
    spend(ctx, session, retryCost)
    totalCost.tokensIn += retryCost.tokensIn
    totalCost.tokensOut += retryCost.tokensOut
    totalCost.usd += retryCost.usd
    reply = retry
  }
  if (reply.content.some((block) => block.type === "tool_use")) return false
  const summary = replyText(reply).trim()
  return ctx.db.tx(() => {
    const live = opts.still()
    if (!live || !summary) return false
    appendEvent(ctx, live, "context_compaction", { summary, trigger: opts.trigger }, totalCost)
    return true
  })
}

const attached = (ctx: Ctx, session: SessionRow, w: WorkspaceRow, result: ToolResult) =>
  result.targets?.length && !result.isError ? attachedInstructions(ctx, session, w, result.targets) : Promise.resolve([])

function record(ctx: Ctx, session: SessionRow, call: GatedCall, result: ToolResult, injected: InstructionFile[]): LlmToolResultBlock {
  const payload: ToolResultPayload = {
    callId: call.id,
    name: call.name,
    output: capText(scrubberOf(ctx, session.id).scrub(result.text)),
    isError: !!result.isError,
  }
  if (injected.length) payload.injectedInstructions = injected
  if (result.public) payload.public = true
  if (result.refused) payload.refused = true
  if (result.invalid) payload.invalid = true
  if (result.image) {
    payload.image = { blobId: newId("blob"), mimeType: result.image.mimeType }
    const file = blobPath(ctx, session.id, payload.image.blobId)
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    writeFileSync(file, result.image.data, { mode: 0o600 })
  }
  appendEvent(ctx, session, "tool_result", payload, result.cost)
  return toolResultBlock(ctx, session.id, payload)
}

async function converse(ctx: Ctx, id: string, turn: Turn, w: WorkspaceRow, slot: ReadyVm): Promise<void> {
  const signal = turn.abort.signal
  const running = () => holds(ctx, id, turn, ["running"])
  let session = running()
  if (!session) return

  if (session.mode === "execution") hideSecretsOf(ctx, id, json<string[]>(session.approved_credential_ids))
  const connectors = session.mode === "execution" ? await connectorTools(ctx, session, w, signal) : { tools: [], problems: [] }
  if (!(session = running())) return
  for (const text of connectors.problems) appendEvent(ctx, session, "system_notice", { text })
  const snapshot = currentSnapshot(ctx, id)?.snapshot ?? null
  let tools = [...builtinTools(ctx, session, snapshot), ...subagentTools(ctx), ...connectors.tools]
  let names = new Set(tools.map((tool) => tool.name))
  let schema = toolSchema(tools)
  let system = systemPrompt(ctx.config, session, w, catalog(ctx, w), { snapshot, webSearch: names.has("web_search") })
  const guest = guestFor(ctx, id, w, slot, signal)
  const limit = COMPACT_AT * contextWindow(ctx, w.id)
  let overhead = estimateTokens([system, schema])
  const execute = async (live: SessionRow, call: GatedCall, checked: boolean): Promise<ToolResult | null> => {
    const tool = tools.find((candidate) => candidate.name === call.name)
    if (!tool) return { text: `There is no tool named "${call.name}".`, isError: true }
    const browserOwner = call.name.startsWith("browser_") && ctx.runtime.browserOwners.get(id)
    if (browserOwner)
      return {
        text: `The browser is in use by subagent ${browserOwner}. Wait for it to finish, or stop it with subagent_cancel.`,
        isError: true,
        refused: true,
      }
    const invalid = tool.invalid?.(call.input)
    if (invalid) return { text: invalid, isError: true, refused: true, invalid: true }
    const gated = checked ? "run" : await gate(ctx, live, w, call, signal, running)
    if (gated === "stopped") return null
    if (gated !== "run" && "cap" in gated) {
      halt(ctx, id, turn, { error: gated.cap, notice: capMessage(gated.cap), event: "budget_or_timeout_reached", unrun: true })
      return null
    }
    if (gated !== "run" && "failed" in gated) {
      halt(ctx, id, turn, {
        error: "llm_error",
        notice: `The safety check could not run, so the agent stopped before acting: ${gated.failed}`,
        unrun: true,
        explains: true,
      })
      return null
    }
    if (gated !== "run" && "halt" in gated) return null
    if (gated !== "run") return gated
    try {
      if (live.mode === "execution") hideSecretsOf(ctx, id, json<string[]>(live.approved_credential_ids))
      const result = await tool.run(call.input, { ctx, sessionId: id, callId: call.id, signal, guest })
      if (!result.image) return result
      const image = await visionImage(result.image.data)
      return image ? { ...result, image } : { ...result, image: undefined, text: `${result.text}\n[The image can't be shown: ${NOT_SHOWN}.]` }
    } catch (error) {
      if (error instanceof SecretSyncFailed) throw error
      return { text: (error as Error).message || "The tool failed.", isError: true }
    }
  }

  const overridden = allowedOnce(ctx, id)
  if (overridden) {
    const result = await execute(session, overridden, true)
    if (!(session = running()) || !result) return
    if (result.paused) return
    const injected = await attached(ctx, session, w, result)
    if (!(session = running())) return
    record(ctx, session, overridden, result, injected)
  }
  let messages = buildMessages(ctx, session, w, names)
  let seen = { tokens: overhead, messages: 0, cached: 0 }
  let compacted = false
  let overflowed = false

  for (;;) {
    if (!(session = running())) return
    if (!sessionAuthorized(ctx, session)) return void abortSession(ctx, id, session.is_scheduled ? "schedule_unauthorized" : "access_revoked")
    const cap = capReached(ctx, session)
    if (cap) return halt(ctx, id, turn, { error: cap, notice: capMessage(cap), event: "budget_or_timeout_reached" })
    const delivered = await deliverPending(ctx, session, w)
    if (!(session = running())) return
    delivered.push(...deliverInbox(ctx, session, w))
    if (delivered.length) {
      const nextSnapshot = currentSnapshot(ctx, id)?.snapshot ?? null
      const nextTools = [...builtinTools(ctx, session, nextSnapshot), ...subagentTools(ctx), ...connectors.tools]
      const toolsChanged = nextTools.length !== tools.length || nextTools.some((tool, index) => tool.name !== tools[index]?.name)
      if (toolsChanged) {
        tools = nextTools
        names = new Set(tools.map((tool) => tool.name))
        schema = toolSchema(tools)
      }
      system = systemPrompt(ctx.config, session, w, catalog(ctx, w), { snapshot: nextSnapshot, webSearch: names.has("web_search") })
      if (toolsChanged) {
        overhead = estimateTokens([system, schema])
        messages = buildMessages(ctx, session, w, names)
        seen = { tokens: overhead, messages: 0, cached: 0 }
      } else {
        const last = messages.at(-1)
        if (last?.role === "user") last.content.push(...delivered)
        else messages.push({ role: "user", content: delivered })
      }
    }

    if (retireOldImages(messages)) seen.cached = 0
    const est = seen.tokens + estimateTokens(messages.slice(seen.messages))
    const compacting = !compacted && (overflowed || est >= limit)
    const request = compacting
      ? compact(ctx, session, w, {
          system,
          schema,
          names,
          signal,
          trigger: "auto",
          still: running,
          messages,
          cachedMessages: seen.cached,
          estimatedTokens: est,
          overflowed,
        })
      : ctx.llm({
          role: "agent",
          workspaceId: w.id,
          system,
          messages: withActiveFooter(ctx, id, messages),
          tools: schema,
          cacheKey: `hortus:agent:${id}`,
          signal,
        })
    const reply = await request.catch((error: Error) => {
      if (!compacted && !compacting && !signal.aborted && TOO_LONG.test(error.message)) return "overflow" as const
      if (!signal.aborted) console.error(`hortusd: model request failed for session ${id}`, error)
      halt(ctx, id, turn, { error: "llm_error", notice: `The model request failed: ${failureText(error)}`, explains: true })
      return null
    })
    if (reply === null) return
    if (reply === "overflow") {
      overflowed = true
      continue
    }
    if (typeof reply === "boolean") {
      compacted = true
      overflowed = false
      if (reply) messages = buildMessages(ctx, session, w, names)
      seen = { tokens: overhead, messages: 0, cached: 0 }
      continue
    }
    spend(ctx, session, replyCost(reply))
    if (!(session = running())) return
    compacted = false
    const tokens = reply.tokensIn + reply.tokensOut

    const cut = reply.stopReason === "max_tokens"
    const refused = reply.stopReason === "refusal"
    const calls = cut || refused ? [] : reply.content.filter((block): block is LlmToolUseBlock => block.type === "tool_use")
    const live = session
    ctx.db.tx(() => {
      appendEvent(ctx, live, "assistant_msg", { text: replyText(reply) }, replyCost(reply))
      for (const call of calls) appendEvent(ctx, live, "tool_call", { callId: call.id, name: call.name, args: call.input })
      if (cut)
        appendEvent(ctx, live, "system_notice", {
          text: CUT_OFF,
          forModel: "Your reply was cut off because it reached the output limit. Continue from where you stopped, in smaller steps.",
        })
      if (refused) appendEvent(ctx, live, "system_notice", { text: "The model declined to continue with this request." })
    })
    if (cut) {
      messages = buildMessages(ctx, session, w, names)
      seen = { tokens, messages: messages.length, cached: 0 }
      continue
    }
    const sentCount = messages.length
    if (!calls.length && !hasPending(ctx, session, w) && !batchReady(ctx, session)) {
      if (!session.is_scheduled || (!ctx.runtime.activeSubagents(id) && !hasInbox(ctx, session))) return finish(ctx, id, turn)
      if (!hasInbox(ctx, session)) await waitForSubagent(ctx, id, signal)
    }
    if (reply.content.length) messages.push({ role: "assistant", content: reply.content })
    seen = { tokens, messages: messages.length, cached: sentCount }
    if (!calls.length) continue
    const results: LlmToolResultBlock[] = []
    for (const [index, call] of calls.entries()) {
      const result = await execute(session, call, false)
      if (!result || result.paused) {
        ctx.db.tx(() => {
          const paused = holds(ctx, id, turn, ["awaiting_approval", "classifier_halted"])
          for (const rest of paused ? calls.slice(index + 1) : []) {
            appendEvent(ctx, paused!, "tool_result", { callId: rest.id, name: rest.name, output: SKIPPED, isError: true, synthetic: true })
          }
        })
        return
      }
      if (!(session = running())) return
      const injected = await attached(ctx, session, w, result)
      if (!(session = running())) return
      results.push(record(ctx, session, call, result, injected))
    }
    messages.push({ role: "user", content: results })
  }
}

const MAX_TIMER_MS = 2 ** 31 - 1

async function prepareContext(ctx: Ctx, id: string, turn: Turn, w: WorkspaceRow): Promise<void> {
  const queued = getSession(ctx, id)
  if (!queued) return
  const gone = (await checkCwd(w, ctx.config.instructions, queued.cwd)) === "missing"
  const scan = snapshotNeeded(ctx, queued) ? await scanWorkspace(w, ctx.config.instructions, queued.cwd) : null
  if (turn.abort.signal.aborted) return
  ctx.db.tx(() => {
    const live = holds(ctx, id, turn, ["queued"])
    if (!live) return
    const told = ctx.db.get(
      "SELECT 1 FROM session_events WHERE session_id = ? AND kind = 'system_notice' AND json_extract(payload, '$.cwdGone') = 1 AND seq > ?",
      id,
      phaseStart(ctx, id),
    )
    if (gone && !told) appendEvent(ctx, live, "system_notice", { text: cwdGoneText(live.cwd), cwdGone: true })
    if (scan && snapshotNeeded(ctx, live)) takeSnapshot(ctx, live, w, scan)
  })
}

async function runTurn(ctx: Ctx, id: string, turn: Turn): Promise<void> {
  const { runtime } = ctx
  const queued = getSession(ctx, id)
  runtime.queueReasons.delete(id)
  if (queued?.status !== "queued") return
  const w = sessionAuthorized(ctx, queued)
  if (!w) return void abortSession(ctx, id, queued.is_scheduled ? "schedule_unauthorized" : "access_revoked")
  const cap = capReached(ctx, queued)
  if (cap) return halt(ctx, id, turn, { error: cap, notice: capMessage(cap), event: "budget_or_timeout_reached" })
  await prepareContext(ctx, id, turn, w)
  if (!holds(ctx, id, turn, ["queued"])) return

  let slot: ReadyVm | null
  try {
    slot = await acquireVm(ctx, queued, w)
  } catch (error) {
    if (!holds(ctx, id, turn, ["queued"])) return
    if (error instanceof BootCancelled) return void (turn.again = true)
    const admission = error instanceof ApiError && error.status === 507
    if (!admission) {
      console.error(`hortusd: could not start a VM for session ${id}`, error)
      return halt(ctx, id, turn, { error: "vm_boot_failed", notice: `The sandbox could not start: ${(error as Error).message}`, explains: true })
    }
    return ctx.db.tx(() => {
      if (failSession(ctx, id, error.code))
        emit(ctx, error.code === "quota_exceeded" ? "quota_exceeded" : "session_failed", { workspaceId: w.id, sessionId: id })
    })
  }
  if (!holds(ctx, id, turn, ["queued"])) return void (runtime.queueReasons.size && runtime.slotFreed())
  if (!slot) {
    runtime.queueReasons.set(id, SLOT_WAIT)
    runtime.broadcast("changed", {})
    return
  }
  runtime.queueReasons.delete(id)
  ctx.db.tx(() => ctx.db.run("UPDATE sessions SET status = 'running', updated = ? WHERE id = ?", nowIso(), id))
  const started = Date.now()
  let timer: NodeJS.Timeout | undefined
  turn.started = started
  turn.armTimeLimit = () => {
    clearTimeout(timer)
    const session = getSession(ctx, id) ?? queued
    const used = Date.now() - started + (queued.is_scheduled ? queued.active_runtime_s * 1000 : 0)
    timer = setTimeout(
      () => {
        halt(ctx, id, turn, { error: "max_runtime", notice: TIME_LIMIT, event: "budget_or_timeout_reached" })
        turn.abort.abort()
      },
      Math.min(MAX_TIMER_MS, Math.max(0, timeLimitMin(ctx, session, getWorkspace(ctx, w.id) ?? w) * 60_000 - used)),
    )
  }
  turn.armTimeLimit()
  try {
    await converse(ctx, id, turn, w, slot)
  } catch (error) {
    if (!(error instanceof SecretSyncFailed)) throw error
    evictSession(ctx, id, { closeMcp: false })
    halt(ctx, id, turn, { error: "secret_sync_failed", notice: SYNC_FAILED })
  } finally {
    clearTimeout(timer)
    turn.started = turn.armTimeLimit = undefined
    ctx.db.tx(() => ctx.db.run("UPDATE sessions SET active_runtime_s = active_runtime_s + ? WHERE id = ?", Math.round((Date.now() - started) / 1000), id))
    const after = getSession(ctx, id)
    const vm = runtime.sessionVms.get(id)
    if (vm) vm.lastUsed = Date.now()
    if (queued.mode === "execution") markWorkspaceMutated(ctx, w.id)
    else if (after && !isTerminal(after.status)) evictStalePlanVm(ctx, id, w.id)
    if (runtime.queueReasons.size) runtime.slotFreed()
  }
}

export function dispatch(ctx: Ctx, id: string): void {
  const { turns } = ctx.runtime
  const active = turns.get(id)
  if (active) {
    active.again = true
    return
  }
  const turn: Turn = { abort: new AbortController(), again: false }
  turns.set(id, turn)
  turn.done = runTurn(ctx, id, turn)
    .catch((error: Error) => {
      console.error(`hortusd: session ${id} stopped unexpectedly`, error)
      halt(ctx, id, turn, { error: "internal_error", notice: `Something went wrong inside hortus: ${error.message}` })
    })
    .finally(() => {
      if (turns.get(id) === turn) turns.delete(id)
      if (turn.again) dispatch(ctx, id)
    })
}

export async function settled(ctx: Ctx): Promise<void> {
  for (let turns = [...ctx.runtime.turns.values()]; turns.length; turns = [...ctx.runtime.turns.values()]) {
    await Promise.all(turns.map((turn) => turn.done))
    await new Promise((resolve) => setImmediate(resolve))
  }
}

export function startEngine(ctx: Ctx): () => void {
  const { runtime } = ctx
  runtime.dispatch = (id) => dispatch(ctx, id)
  runtime.slotFreed = () => setImmediate(() => [...runtime.queueReasons.keys()].forEach((id) => dispatch(ctx, id)))
  const sweep = setInterval(() => sweepIdleVms(ctx), SWEEP_MS).unref()
  let day = utcDay()
  const scheduler = setInterval(() => {
    tickSchedules(ctx)
    if (day !== (day = utcDay())) runtime.broadcast("changed", {})
  }, ctx.config.schedules.tick_s * 1000).unref()
  for (const { id } of ctx.db.all<{ id: string }>("SELECT id FROM sessions WHERE status = 'queued' ORDER BY updated")) dispatch(ctx, id)
  return () => {
    clearInterval(sweep)
    clearInterval(scheduler)
  }
}
