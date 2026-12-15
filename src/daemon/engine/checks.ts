import { request as httpRequest, type IncomingMessage } from "node:http"

import { capSplit, CHECK_OUTPUT_HEAD, CHECK_OUTPUT_TAIL, trimUtf8End } from "../../shared/exec.ts"
import type { CheckedKind, CheckStatus, Confidentiality, ScheduleCheckRun } from "../../shared/model.ts"
import type { Ctx } from "../context.ts"
import { recordAccess } from "../core/access.ts"
import { getWorkspace, isWorkspaceAdmin, usable } from "../core/acl.ts"
import { documentFilter, getDataSource } from "../core/data-sources.ts"
import { dispatcherFor } from "../core/egress.ts"
import { emit } from "../core/notify.ts"
import { piScan } from "../core/pi.ts"
import { revalidate } from "../core/revalidate.ts"
import { abortSession, appendEvent, getSession } from "../core/sessions.ts"
import { spendBlocked } from "../core/usage.ts"
import { nowIso } from "../crypto.ts"
import { json } from "../db/index.ts"
import type { ScheduleCheckRunRow, ScheduleRow, UserRow, WorkspaceRow } from "../db/rows.ts"
import { ApiError, forbidden, invalid, notFound } from "../errors.ts"
import { EgressBlocked, readCapped, safeFetch } from "../net/http.ts"
import type { MuxChannel } from "../ssh/mux.ts"
import { originOf } from "../web/auth.ts"
import { ChannelSocket } from "../web/proxy.ts"
import { MAX_STREAMS, webVmOf } from "../web/sandbox.ts"
import { getSite, logsArePrivate } from "../web/sites.ts"
import { runCommandCheck, type CommandOutcome } from "./checkvm.ts"
import {
  activeRun,
  advance,
  checkUrlProblem,
  cursorNow,
  getSchedule,
  insertScheduledSession,
  intervalProblem,
  isPaused,
  launchBlocker,
  noActiveAdmin,
  recordSkip,
  todayUtc,
  triggersToday,
  visibleSchedule,
  type StoredCheckConfig,
} from "./schedules.ts"
import { hideSecretsOf, scrubberOf } from "./scrub.ts"

export type Probe = CommandOutcome & { cursor?: string }

const BODY_CAP = 1024 * 1024
const DATA_SOURCE_BATCH = 25
const DATA_SOURCE_LINE_BYTES = 512
const KEEP_RUNS = 50
const ZERO_EXECUTION: CheckStatus[] = [
  "suppressed_overlap",
  "suppressed_paused",
  "suppressed_budget",
  "suppressed_config_invalid",
  "skipped_vm_busy",
  "skipped_quota",
  "skipped_disk_low",
]

const capped = (text: string) => capSplit(text, CHECK_OUTPUT_HEAD, CHECK_OUTPUT_TAIL)
const configOf = (row: ScheduleRow) => json<StoredCheckConfig>(row.check_config ?? "{}")

function result(outcome: Probe["outcome"], fields: Partial<Probe> & { confidentiality: Confidentiality; started?: number }): Probe {
  const { started, ...rest } = fields
  return { outcome, exitCode: null, signal: null, error: null, output: "", durationMs: started ? Date.now() - started : 0, ...rest }
}

function judge(config: StoredCheckConfig, status: number, body: string): string | null {
  const [low, high] = config.expect_status ?? [200, 299]
  if (status < low || status > high) return `Expected status ${low}–${high}, got ${status}.`
  if (config.expect_substring && !body.includes(config.expect_substring)) return `The response doesn't contain "${config.expect_substring}".`
  if (config.fail_substring && body.includes(config.fail_substring)) return `The response contains "${config.fail_substring}".`
  return null
}

const BROKEN_ANSWER = "The connection broke before the whole answer arrived."

function responseText(head: string, body: string, truncated: boolean): string {
  return `${head}${body ? `\n\n${body}` : ""}${truncated ? "\n\n[Only the first 1 MB of the response was read.]" : ""}`
}

function egressPrivate(ctx: Ctx, w: WorkspaceRow): boolean {
  return ctx.config.network.egress_allow_cidrs.length > 0 || json<unknown[]>(w.egress_allow_cidrs).length > 0
}

const timedOut = (signal: AbortSignal) => signal.reason instanceof DOMException && signal.reason.name === "TimeoutError"

async function probeHttp(ctx: Ctx, row: ScheduleRow, w: WorkspaceRow, cancel: AbortSignal): Promise<Probe> {
  const confidentiality = egressPrivate(ctx, w) ? "PRIVATE" : "PUBLIC"
  const config = configOf(row)
  const problem = checkUrlProblem(ctx, config.url ?? "")
  if (problem) return result("check_error", { error: problem, confidentiality })
  const method = config.method ?? "GET"
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(row.check_timeout_s * 1000)])
  const started = Date.now()
  try {
    const response = await safeFetch(config.url!, {
      dispatcher: dispatcherFor(ctx, { allow: "workspace", workspaceId: w.id }),
      method,
      headers: { "user-agent": "hortus-check" },
      signal,
      redirects: { max: 3 },
    })
    const { data, truncated } = method === "HEAD" ? { data: Buffer.alloc(0), truncated: false } : await readCapped(response, BODY_CAP)
    const mismatch = judge(config, response.status, data.toString("utf8"))
    const output = responseText(`${method} ${config.url} → HTTP ${response.status}`, data.toString("utf8"), truncated)
    return result(mismatch ? "anomaly" : "ok", { exitCode: response.status, error: mismatch, output, confidentiality, started })
  } catch (error) {
    if (cancel.aborted) throw error
    if (timedOut(signal)) return result("anomaly", { error: `No answer within ${row.check_timeout_s} seconds.`, confidentiality, started })
    const reason = (error as ApiError).details && ((error as ApiError).details as { reason?: string }).reason
    if (error instanceof EgressBlocked && reason !== "no_address") return result("check_error", { error: error.message, confidentiality, started })
    const message = error instanceof ApiError ? error.message : BROKEN_ANSWER
    return result("anomaly", { error: message, output: message, confidentiality, started })
  }
}

function readResponse(response: IncomingMessage, signal: AbortSignal): Promise<{ status: number; data: Buffer; truncated: boolean }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    signal.addEventListener("abort", () => reject(signal.reason), { once: true })
    response.on("data", (chunk: Buffer) => {
      chunks.push(chunk)
      size += chunk.length
      if (size > BODY_CAP) response.destroy()
    })
    response.on("close", () => {
      if (signal.aborted) reject(signal.reason)
      else resolve({ status: response.statusCode ?? 0, data: Buffer.concat(chunks).subarray(0, BODY_CAP), truncated: size > BODY_CAP })
    })
    response.on("error", (error) => (size > BODY_CAP ? undefined : reject(error)))
  })
}

async function probeSite(ctx: Ctx, row: ScheduleRow, cancel: AbortSignal): Promise<Probe> {
  const site = row.check_web_site_id ? getSite(ctx, row.check_web_site_id) : undefined
  if (!ctx.config.web.base_domain)
    return result("check_error", {
      error: "Web hosting is turned off on this hortus server. Ask a System Admin to turn it on, or change the check.",
      confidentiality: "PUBLIC",
    })
  if (!site || site.workspace_id !== row.workspace_id) {
    return result("check_error", {
      error: "The web app this check looked at was deleted, or none is chosen. Choose one in the schedule's settings.",
      confidentiality: "PUBLIC",
    })
  }
  const confidentiality = logsArePrivate(ctx, site) ? "PRIVATE" : "PUBLIC"
  if (!site.enabled)
    return result("check_error", { error: `Web app "${site.name}" is turned off. Turn it on in Apps, or choose another app to check.`, confidentiality })
  const config = configOf(row)
  const path = config.path ?? "/"
  const state = webVmOf(ctx, row.workspace_id)
  const mux = state?.status === "running" ? state.handle?.mux : null
  const started = Date.now()
  if (!state || !mux) return result("anomaly", { error: "The web sandbox is not running. Start it from Apps.", confidentiality, started })
  if (mux.size >= MAX_STREAMS) return result("anomaly", { error: "The web sandbox is too busy to answer.", confidentiality, started })
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(row.check_timeout_s * 1000)])
  const origin = new URL(originOf(ctx, site))
  const front = new URL(ctx.config.console.base_url)
  let answered = false
  try {
    const opening = mux.open({ kind: "tcp", conn: 0, port: site.port })
    const channel = await new Promise<MuxChannel>((resolve, reject) => {
      const abort = () => {
        reject(signal.reason)
        opening.then(
          (late) => late.close(),
          () => {},
        )
      }
      if (signal.aborted) return abort()
      signal.addEventListener("abort", abort, { once: true })
      opening.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort))
    })
    const socket = new ChannelSocket(channel)
    const { status, data, truncated } = await new Promise<Awaited<ReturnType<typeof readResponse>>>((resolve, reject) => {
      const request = httpRequest({
        createConnection: () => socket,
        method: "GET",
        path,
        signal,
        headers: {
          host: origin.host,
          "x-forwarded-proto": front.protocol.slice(0, -1),
          "x-forwarded-host": origin.host,
          "x-forwarded-port": front.port || (front.protocol === "https:" ? "443" : "80"),
          "user-agent": "hortus-check",
          connection: "close",
        },
      })
      request.once("response", (response) => {
        answered = true
        readResponse(response, signal).then(resolve, reject)
      })
      request.once("error", reject)
      request.end()
    })
    const body = data.toString("utf8")
    const shown = truncated ? state.scrubber.trimCut(trimUtf8End(data).toString("utf8"), "")[0] : body
    const scrubbed = state.scrubber.scrub(responseText(`GET ${path} → HTTP ${status}`, shown, truncated))
    const mismatch = [502, 503, 504].includes(status) ? `The web app answered ${status}.` : judge(config, status, body)
    return result(mismatch ? "anomaly" : "ok", { exitCode: status, error: mismatch, output: scrubbed, confidentiality, started })
  } catch (error) {
    if (cancel.aborted) throw error
    const message = timedOut(signal)
      ? `No answer within ${row.check_timeout_s} seconds.`
      : answered
        ? BROKEN_ANSWER
        : "The web app is not accepting connections."
    return result("anomaly", { error: message, output: message, confidentiality, started })
  }
}

type Cursor = { updated: string; id: number }
type MatchedDoc = { id: number; doc_id: string; title: string; author: string; ts: string; body: string; updated: string }

function clipBytes(text: string, max: number): string {
  const bytes = Buffer.from(text)
  if (bytes.length <= max) return text
  return `${bytes
    .subarray(0, max - 3)
    .toString("utf8")
    .replace(/�+$/, "")}...`
}

function probeDataSource(ctx: Ctx, row: ScheduleRow, w: WorkspaceRow): Probe {
  const dataSource = row.check_data_source_id ? getDataSource(ctx, row.check_data_source_id) : undefined
  if (!dataSource || dataSource.kind === "workspace_logs" || !usable(ctx, w, "data_source", dataSource.id))
    return result("check_error", {
      error: "The data source this check watches was deleted, turned off or isn't allowed here, or none is chosen. Choose one in the schedule's settings.",
      confidentiality: dataSource?.confidentiality ?? "PUBLIC",
    })
  const started = Date.now()
  const cursor = json<Cursor>(row.check_cursor ?? cursorNow())
  const query = configOf(row).query ?? ""
  const match = documentFilter(query)
  const docs = ctx.db.all<MatchedDoc>(
    `SELECT d.id, d.doc_id, d.title, d.author, d.ts, d.body, d.updated FROM data_source_documents d
     WHERE d.data_source_id = ? AND (d.updated > ? OR (d.updated = ? AND d.id > ?))${match.filters.map((filter) => ` AND ${filter}`).join("")}
     ORDER BY d.updated, d.id LIMIT ?`,
    dataSource.id,
    cursor.updated,
    cursor.updated,
    cursor.id,
    ...match.params,
    DATA_SOURCE_BATCH + 1,
  )
  const batch = docs.slice(0, DATA_SOURCE_BATCH)
  const about = `"${dataSource.name}"${query ? ` matching "${query}"` : ""}`
  if (!batch.length) return result("ok", { exitCode: 0, output: `No new or updated items in ${about}.`, confidentiality: dataSource.confidentiality, started })
  const lines = batch.map((doc) =>
    clipBytes(
      `- ${doc.title || doc.doc_id}${doc.author ? ` (${doc.author})` : ""}, ${doc.ts || doc.updated}: ${doc.body.replace(/\s+/g, " ").trim()}`,
      DATA_SOURCE_LINE_BYTES,
    ),
  )
  const more = docs.length > DATA_SOURCE_BATCH ? "\n\nMore items are waiting; the next check picks them up." : ""
  const last = batch.at(-1)!
  return result("anomaly", {
    exitCode: batch.length,
    output: `${batch.length} new or updated item${batch.length === 1 ? "" : "s"} in ${about}:\n\n${lines.join("\n")}${more}`,
    confidentiality: dataSource.confidentiality,
    cursor: JSON.stringify({ updated: last.updated, id: last.id }),
    started,
  })
}

async function probe(
  ctx: Ctx,
  row: ScheduleRow,
  w: WorkspaceRow,
  options: { runId: string; signal: AbortSignal; manual: boolean; ephemeral: boolean },
): Promise<Probe> {
  let outcome: Probe
  if (row.check_kind === "http") outcome = await probeHttp(ctx, row, w, options.signal)
  else if (row.check_kind === "web_site") outcome = await probeSite(ctx, row, options.signal)
  else if (row.check_kind === "data_source") outcome = probeDataSource(ctx, row, w)
  else outcome = await runCommandCheck(ctx, row, options)
  return row.check_kind === "command" ? outcome : { ...outcome, output: capped(outcome.output) }
}

export function resultText(kind: CheckedKind, exitCode: number | null): string {
  if (exitCode === null) return kind === "command" ? "no exit code" : "no answer"
  if (kind === "command") return `exit code ${exitCode}`
  if (kind === "data_source") return `${exitCode} new item${exitCode === 1 ? "" : "s"}`
  return `HTTP ${exitCode}`
}

type RunFields = {
  status: CheckStatus
  probe?: Probe
  error?: string | null
  manual: boolean
  dryRun: boolean
  triggeredSessionId?: string | null
}

function recordRun(ctx: Ctx, row: ScheduleRow, fields: RunFields): number {
  const now = nowIso()
  const ranNothing = !fields.probe || fields.probe.outcome.startsWith("skipped_")
  if (!fields.manual && ranNothing && ZERO_EXECUTION.includes(fields.status)) {
    const latest = ctx.db.get<ScheduleCheckRunRow>("SELECT * FROM schedule_check_runs WHERE schedule_id = ? ORDER BY id DESC LIMIT 1", row.id)
    const latestRanNothing = latest && latest.exit_code === null && !latest.output && latest.error === null
    if (latestRanNothing && latest.status === fields.status && latest.mode === row.mode && !latest.manual) {
      ctx.db.run("UPDATE schedule_check_runs SET repeat_count = repeat_count + 1, last_seen_at = ? WHERE id = ?", now, latest.id)
      return latest.id
    }
  }
  const probe = fields.probe
  const id = Number(
    ctx.db.run(
      `INSERT INTO schedule_check_runs (schedule_id, workspace_id, check_kind, mode, status, last_seen_at, exit_code, signal, error, duration_ms, manual, dry_run,
         confidentiality, output, triggered_session_id, created)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.id,
      row.workspace_id,
      row.check_kind,
      row.mode,
      fields.status,
      now,
      probe?.exitCode ?? null,
      probe?.signal ?? null,
      fields.error ?? probe?.error ?? null,
      probe?.durationMs ?? 0,
      fields.manual ? 1 : 0,
      fields.dryRun ? 1 : 0,
      probe?.confidentiality ?? "PUBLIC",
      probe?.output ?? "",
      fields.triggeredSessionId ?? null,
      now,
    ).lastInsertRowid,
  )
  ctx.db.run(
    "DELETE FROM schedule_check_runs WHERE schedule_id = ? AND id NOT IN (SELECT id FROM schedule_check_runs WHERE schedule_id = ? ORDER BY id DESC LIMIT ?)",
    row.id,
    row.id,
    KEEP_RUNS,
  )
  return id
}

function setStatus(ctx: Ctx, id: string, status: CheckStatus, extra: Record<string, unknown> = {}): void {
  const updates = { last_check_status: status, last_check_at: nowIso(), ...extra }
  ctx.db.run(`UPDATE schedules SET ${Object.keys(updates).map((key) => `${key} = ?`)} WHERE id = ?`, ...Object.values(updates), id)
}

function notifySchedule(ctx: Ctx, type: "schedule_check_failed" | "schedule_check_error", row: ScheduleRow, status: CheckStatus): void {
  emit(ctx, type, {
    workspaceId: row.workspace_id,
    schedule: { id: row.id, name: row.name, lastCheckStatus: status },
  })
}

function precheck(ctx: Ctx, row: ScheduleRow, w: WorkspaceRow): CheckStatus | null {
  if (row.mode === "script") return null
  if (activeRun(ctx, row)) return "suppressed_overlap"
  if (isPaused(ctx)) return "suppressed_paused"
  if (w.config_invalid) return "suppressed_config_invalid"
  if (spendBlocked(ctx, w.id)) return "suppressed_budget"
  return null
}

function suppression(ctx: Ctx, row: ScheduleRow, w: WorkspaceRow, failures: number, now: Date): CheckStatus | null {
  if (failures < row.trigger_after_failures) return "suppressed_threshold"
  if (row.retrigger_policy === "on_transition" && row.triggered_since_ok) return "suppressed_transition"
  if (row.last_trigger_at && now.getTime() - new Date(row.last_trigger_at).getTime() < row.cooldown_min * 60_000) return "suppressed_cooldown"
  if (triggersToday(row, now) >= row.max_triggers_per_day) return "suppressed_daily_cap"
  return precheck(ctx, row, w)
}

type Settled = { runId: number; status: CheckStatus; sessionId?: string; probe: Probe }

function settle(ctx: Ctx, scheduleId: string, revision: number, probe: Probe, manual: boolean, occurrence: Date): Settled | null {
  return ctx.db.tx((): Settled | null => {
    const row = getSchedule(ctx, scheduleId)
    if (!row || row.revision !== revision) return null
    const w = getWorkspace(ctx, row.workspace_id)
    if (!w) return null
    const now = new Date(Math.max(occurrence.getTime(), row.last_trigger_at ? Date.parse(row.last_trigger_at) : 0))
    const done = (status: CheckStatus, extra: Record<string, unknown> = {}, run: Partial<RunFields> = {}): Settled => {
      setStatus(ctx, row.id, status, extra)
      return { runId: recordRun(ctx, row, { status, probe, manual, dryRun: false, ...run }), status, probe, sessionId: run.triggeredSessionId ?? undefined }
    }
    if (probe.outcome === "ok") return done("ok", { consecutive_failures: 0, consecutive_check_errors: 0, triggered_since_ok: 0 })
    if (probe.outcome === "check_error") {
      const errors = row.consecutive_check_errors + 1
      if (errors >= 3 && (errors - 3) % 10 === 0) notifySchedule(ctx, "schedule_check_error", row, "check_error")
      return done("check_error", { consecutive_check_errors: errors })
    }
    if (probe.outcome !== "anomaly") return done(probe.outcome)
    const failures = row.consecutive_failures + 1
    const counters = { consecutive_failures: failures, consecutive_check_errors: 0 }
    const suppressed = suppression(ctx, row, w, failures, now)
    if (suppressed) return done(suppressed, counters)
    const today = todayUtc(now)
    const trigger = {
      ...counters,
      triggers_today_day: today,
      triggers_today_count: triggersToday(row, now) + 1,
      last_trigger_at: now.toISOString(),
      triggered_since_ok: 1,
      ...(probe.cursor ? { check_cursor: probe.cursor } : {}),
    }
    if (row.mode === "script") {
      notifySchedule(ctx, "schedule_check_failed", row, "triggered")
      return done("triggered", trigger)
    }
    const blocker = launchBlocker(ctx, row, w)
    if (blocker)
      return done("suppressed_config_invalid", counters, {
        error: `${row.check_kind === "data_source" ? "Found new items" : "Found a problem"}, but the run couldn't start: ${blocker.text}.`,
      })
    const sessionId = insertScheduledSession(ctx, row, w, now.toISOString())
    return done("triggered", { ...trigger, active_session_id: sessionId, last_fire_at: now.toISOString() }, { triggeredSessionId: sessionId })
  })
}

function checkNotice(row: ScheduleRow, probe: Probe, flagged: boolean, output: string): Record<string, unknown> {
  const result = resultText(row.check_kind as CheckedKind, probe.exitCode)
  return {
    subtype: "schedule_check_output",
    text: output,
    check: { scheduleId: row.id, scheduleName: row.name, checkKind: row.check_kind, result, durationMs: probe.durationMs },
    piFlagged: flagged,
  }
}

async function bootstrap(ctx: Ctx, row: ScheduleRow, settled: Settled): Promise<void> {
  const sessionId = settled.sessionId!
  hideSecretsOf(ctx, sessionId, json(row.credential_ids))
  const scrubbed = scrubberOf(ctx, sessionId).scrub(settled.probe.output)
  const output = scrubbed === settled.probe.output ? scrubbed : capped(scrubbed)
  const { flagged } = await piScan(ctx, { workspaceId: row.workspace_id, sessionId, source: `the check of schedule "${row.name}"`, text: output })
  const launched = ctx.db.tx(() => {
    const session = getSession(ctx, sessionId)
    if (session?.status !== "queued") return false
    const stop = isPaused(ctx)
      ? "paused"
      : launchBlocker(
          ctx,
          { credential_ids: session.approved_credential_ids, mcp_server_ids: session.approved_mcp_server_ids },
          getWorkspace(ctx, row.workspace_id),
        )?.reason
    if (stop) {
      abortSession(ctx, sessionId, stop)
      return false
    }
    appendEvent(ctx, session, "system_notice", checkNotice(row, settled.probe, flagged, output))
    recordAccess(ctx, sessionId, {
      kind: "schedule_check",
      ref: row.id,
      confidentiality: settled.probe.confidentiality,
      integrity: "TAINTED",
      piFlagged: flagged,
    })
    return true
  })
  if (launched) ctx.runtime.dispatch(sessionId)
}

export const checkInFlight = (ctx: Ctx, scheduleId: string) => ctx.runtime.scheduleChecks.has(scheduleId)

async function withCheckSlot<T>(ctx: Ctx, scheduleId: string, task: (signal: AbortSignal) => Promise<T>, onCancel: () => T): Promise<T> {
  const controller = new AbortController()
  ctx.runtime.scheduleChecks.set(scheduleId, controller)
  try {
    return await task(controller.signal)
  } catch (error) {
    if (controller.signal.aborted) return onCancel()
    throw error
  } finally {
    if (ctx.runtime.scheduleChecks.get(scheduleId) === controller) ctx.runtime.scheduleChecks.delete(scheduleId)
  }
}

const runAndSettle = (ctx: Ctx, row: ScheduleRow, w: WorkspaceRow, manual: boolean, occurrence: Date): Promise<Settled | null> =>
  withCheckSlot(
    ctx,
    row.id,
    async (signal) => {
      const outcome = await probe(ctx, row, w, { runId: `${row.id}-${Date.now()}`, signal, manual, ephemeral: !row.enabled })
      if (signal.aborted) return null
      const settled = settle(ctx, row.id, row.revision, outcome, manual, occurrence)
      if (settled?.sessionId)
        await bootstrap(ctx, row, settled).catch((error) => {
          console.error(`hortusd: the run started by the check of schedule ${row.id} could not start`, error)
          abortSession(ctx, settled.sessionId!, "internal_error")
        })
      return settled
    },
    () => null,
  )

function zeroExecution(ctx: Ctx, row: ScheduleRow, status: CheckStatus, manual: boolean): number {
  setStatus(ctx, row.id, status)
  return recordRun(ctx, row, { status, manual, dryRun: false })
}

export function tickCheck(ctx: Ctx, id: string, now: Date): void {
  const started = ctx.db.tx(() => {
    const due = advance(ctx, id, now)
    if (!due) return null
    const { row, w, stagger } = due
    const skipped = intervalProblem(ctx, row, stagger) ?? noActiveAdmin(ctx, w)
    if (skipped) {
      recordSkip(ctx, id, now.toISOString(), skipped)
      return null
    }
    if (row.check_kind === "data_source" && (!row.check_data_source_id || !usable(ctx, w, "data_source", row.check_data_source_id))) {
      revalidate(ctx)
      return null
    }
    const status = precheck(ctx, row, w)
    if (status) {
      zeroExecution(ctx, row, status, false)
      return null
    }
    if (checkInFlight(ctx, id)) return null
    return { row: getSchedule(ctx, id)!, w, occurrence: new Date(row.next_fire_at) }
  })
  if (started)
    void runAndSettle(ctx, started.row, started.w, false, started.occurrence).catch((error) => console.error(`hortusd: check of schedule ${id} failed`, error))
}

export function runView(row: ScheduleCheckRunRow): ScheduleCheckRun {
  return {
    id: row.id,
    scheduleId: row.schedule_id,
    checkKind: row.check_kind,
    mode: row.mode,
    status: row.status,
    repeatCount: row.repeat_count,
    lastSeenAt: row.last_seen_at,
    exitCode: row.exit_code,
    signal: row.signal,
    error: row.error,
    durationMs: row.duration_ms,
    manual: !!row.manual,
    dryRun: !!row.dry_run,
    confidentiality: row.confidentiality,
    output: row.output,
    triggeredSessionId: row.triggered_session_id,
    created: row.created,
  }
}

export const runsOf = (ctx: Ctx, scheduleId: string, limit = KEEP_RUNS) =>
  ctx.db.all<ScheduleCheckRunRow>("SELECT * FROM schedule_check_runs WHERE schedule_id = ? ORDER BY id DESC LIMIT ?", scheduleId, limit)

export function listRuns(ctx: Ctx, actor: UserRow, workspaceId: string, scheduleId: string): ScheduleCheckRun[] {
  const { row } = visibleSchedule(ctx, actor, workspaceId, scheduleId)
  return runsOf(ctx, row.id).map(runView)
}

const getRun = (ctx: Ctx, id: number) => ctx.db.get<ScheduleCheckRunRow>("SELECT * FROM schedule_check_runs WHERE id = ?", id)!

export async function runCheckNow(ctx: Ctx, actor: UserRow, workspaceId: string, scheduleId: string, dryRun: boolean): Promise<ScheduleCheckRun> {
  const { row, w } = visibleSchedule(ctx, actor, workspaceId, scheduleId)
  if (!isWorkspaceAdmin(ctx, actor.id, w) && row.check_kind !== "none" && (!row.enabled || !dryRun))
    throw forbidden("Only a Workspace Admin can run this check. Members can test checks of schedules that are on.")
  return checkNow(ctx, row, w, dryRun)
}

export async function operatorCheck(ctx: Ctx, scheduleId: string, dryRun: boolean): Promise<ScheduleCheckRun> {
  const row = getSchedule(ctx, scheduleId)
  const w = row && getWorkspace(ctx, row.workspace_id)
  if (!row || !w) throw notFound("Schedule")
  return checkNow(ctx, row, w, dryRun)
}

async function checkNow(ctx: Ctx, row: ScheduleRow, w: WorkspaceRow, dryRun: boolean): Promise<ScheduleCheckRun> {
  if (row.check_kind === "none") throw invalid("This schedule has no check to run. Add a check to the schedule first.")
  if (!dryRun && !row.enabled) throw invalid("Turn the schedule on before running its check for real, or run a test instead.")
  if (checkInFlight(ctx, row.id)) throw new ApiError(409, "check_running", "A check of this schedule is already running. Wait for it to finish.")
  const changed = (): never => {
    const live = getSchedule(ctx, row.id)
    if (!live) throw notFound("Schedule")
    if (!live.enabled && !dryRun) throw new ApiError(409, "schedule_changed", "The schedule was turned off while its check ran, so the result was not saved.")
    throw new ApiError(409, "schedule_changed", "The schedule was changed while its check ran. Run the check again.")
  }
  if (!dryRun) {
    const status = precheck(ctx, row, w)
    if (status)
      return runView(
        getRun(
          ctx,
          ctx.db.tx(() => zeroExecution(ctx, row, status, true)),
        ),
      )
    const settled = (await runAndSettle(ctx, row, w, true, new Date())) ?? changed()
    return runView(getRun(ctx, settled.runId))
  }
  return withCheckSlot(
    ctx,
    row.id,
    async (signal) => {
      const outcome = await probe(ctx, row, w, { runId: `${row.id}-${Date.now()}`, signal, manual: true, ephemeral: !row.enabled })
      if (signal.aborted) return changed()
      const status: CheckStatus = outcome.outcome === "anomaly" ? "failed" : outcome.outcome
      const live = getSchedule(ctx, row.id)
      if (!live) return changed()
      return runView(
        getRun(
          ctx,
          ctx.db.tx(() => recordRun(ctx, live, { status, probe: outcome, manual: true, dryRun: true })),
        ),
      )
    },
    changed,
  )
}
