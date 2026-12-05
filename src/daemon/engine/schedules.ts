import { existsSync } from "node:fs"
import { RRuleTemporal } from "rrule-temporal"
import { Temporal } from "temporal-polyfill"

import type { Mode, Schedule } from "../../shared/model.ts"
import type { Ctx } from "../context.ts"
import { scheduleAuthorized } from "../core/access.ts"
import { administeredWorkspace, getWorkspace } from "../core/acl.ts"
import { revalidate } from "../core/revalidate.ts"
import { abortSession, getSession, isTerminal, voidApproval } from "../core/sessions.ts"
import { newId, nowIso } from "../crypto.ts"
import { json } from "../db/index.ts"
import type { ScheduleRow, UserRow, WorkspaceRow } from "../db/rows.ts"
import { ApiError, invalid, notFound } from "../errors.ts"
import { assertMountable, MAX_PLAN_BYTES } from "./mounts.ts"

export type ScheduleSpec = { rrule: string; dtstart: string; tzid: string }
export type ScheduleInput = ScheduleSpec & {
  name: string
  prompt: string
  mode: Mode
  credentialIds: string[]
  mcpServerIds: string[]
  maxRuntimeMin: number
  enabled: boolean
}

const LOOKAHEAD = 2000
const WORK_BUDGET_MS = 100
const MAX_CANDIDATES = 10_000
const LAST_RUN_MS = Date.UTC(9999, 11, 31)
const TOO_SLOW = "That repeat rule takes too long to work out. Use a simpler one."
const MAX_COUNT = 1000

function cpuMs(): number {
  const { user, system } = process.threadCpuUsage()
  return (user + system) / 1000
}

class OutOfTime extends ApiError {
  constructor() {
    super(400, "invalid", TOO_SLOW)
  }
}

function recurrence(spec: ScheduleSpec): RRuleTemporal {
  if (/FREQ=SECONDLY/i.test(spec.rrule)) throw invalid("Schedules can't repeat every second.")
  if (/[\r\n:]/.test(spec.rrule))
    throw invalid("Write the repeat rule as a single rule such as FREQ=DAILY;BYHOUR=9. The start time and time zone have their own fields.")
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(spec.dtstart))
    throw invalid("Write the start as a local date and time, for example 2026-01-05T09:00:00, and put the time zone in its own field.")
  let rule: RRuleTemporal
  try {
    rule = new RRuleTemporal({
      rruleString: spec.rrule,
      dtstart: Temporal.PlainDateTime.from(spec.dtstart).toZonedDateTime(spec.tzid),
      maxCandidateEvaluations: MAX_CANDIDATES,
    })
  } catch (error) {
    throw invalid(`That repeat rule, start time or time zone can't be used: ${error instanceof Error ? error.message : String(error)}`)
  }
  if ((rule.options().count ?? 0) > MAX_COUNT) throw invalid(`A repeat rule can count up to ${MAX_COUNT} runs. Use an end date (UNTIL) for a longer schedule.`)
  return rule
}

export function firingsAfter(spec: ScheduleSpec, after: Date, count: number): Date[] {
  const rule = recurrence(spec)
  const firings: Date[] = []
  const deadline = cpuMs() + WORK_BUDGET_MS
  const more = () => firings.length < count && cpuMs() < deadline
  try {
    if (rule.options().count) {
      rule.all((firing) => {
        if (firing.epochMilliseconds > LAST_RUN_MS) return false
        if (firing.epochMilliseconds > after.getTime()) firings.push(new Date(firing.epochMilliseconds))
        return more()
      })
    } else {
      for (let cursor = after; more();) {
        const next = rule.next(cursor)
        if (!next || next.epochMilliseconds > LAST_RUN_MS) break
        cursor = new Date(next.epochMilliseconds)
        firings.push(cursor)
      }
    }
  } catch (error) {
    throw invalid(
      /Maximum (iterations|candidate evaluations)/.test(String(error)) ? TOO_SLOW : "That repeat rule never matches a date. Check its days and months.",
    )
  }
  if (!firings.length && cpuMs() >= deadline) throw new OutOfTime()
  return firings
}

function firstFiring(ctx: Ctx, spec: ScheduleSpec, now: Date, enabled: boolean): string | null {
  const firings = firingsAfter(spec, now, LOOKAHEAD)
  if (!firings.length && enabled) throw invalid("That schedule would never run again. Check the start time and the repeat rule.")
  const minimum = ctx.config.limits.min_schedule_interval_min
  if (firings.some((firing, i) => i > 0 && firing.getTime() - firings[i - 1]!.getTime() < minimum * 60_000)) {
    throw invalid(`Schedules can run at most once every ${minimum} minutes.`)
  }
  return firings[0]?.toISOString() ?? null
}

export function checkSchedule(ctx: Ctx, w: WorkspaceRow, input: ScheduleInput): { name: string; rrule: string; nextFireAt: string | null } {
  const name = input.name.trim()
  if (!name || name.length > 64) throw invalid("Give the schedule a name (up to 64 characters).")
  if (!input.prompt.trim()) throw invalid("Write what the scheduled run should do.")
  if (Buffer.byteLength(input.prompt) > MAX_PLAN_BYTES) throw invalid("Schedule prompts can be up to 32 KB.")
  if (input.mode === "plan" && (input.credentialIds.length || input.mcpServerIds.length)) {
    throw invalid("A schedule that starts in Plan mode can't have credentials or connectors; the plan requests them for approval.")
  }
  if (input.enabled) assertMountable(ctx, w, input.credentialIds, input.mcpServerIds)
  const rrule = input.rrule.trim().replace(/^RRULE:/i, "")
  return { name, rrule, nextFireAt: firstFiring(ctx, { ...input, rrule }, new Date(), input.enabled) }
}

export const getSchedule = (ctx: Ctx, id: string) => ctx.db.get<ScheduleRow>("SELECT * FROM schedules WHERE id = ?", id)

function managed(ctx: Ctx, actor: UserRow, workspaceId: string, id: string): { row: ScheduleRow; w: WorkspaceRow } {
  const row = getSchedule(ctx, id)
  if (row?.workspace_id !== workspaceId) throw notFound("Schedule")
  return { row, w: administeredWorkspace(ctx, actor, row.workspace_id) }
}

export function insertSchedule(ctx: Ctx, w: WorkspaceRow, creatorId: string, input: ScheduleInput): string {
  const { name, rrule, nextFireAt } = checkSchedule(ctx, w, input)
  const id = newId("sch")
  ctx.db.run(
    `INSERT INTO schedules (id, workspace_id, created_by_user_id, name, mode, prompt, credential_ids, mcp_server_ids, rrule, dtstart, tzid, max_runtime_min, enabled, next_fire_at, created)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    w.id,
    creatorId,
    name,
    input.mode,
    input.prompt,
    JSON.stringify(input.credentialIds),
    JSON.stringify(input.mcpServerIds),
    rrule,
    input.dtstart,
    input.tzid,
    input.maxRuntimeMin,
    input.enabled ? 1 : 0,
    nextFireAt ?? nowIso(),
    nowIso(),
  )
  return id
}

export function createSchedule(ctx: Ctx, actor: UserRow, workspaceId: string, input: ScheduleInput): string {
  return ctx.db.tx(() => insertSchedule(ctx, administeredWorkspace(ctx, actor, workspaceId), actor.id, input))
}

export function updateSchedule(ctx: Ctx, actor: UserRow, workspaceId: string, id: string, input: ScheduleInput): void {
  ctx.db.tx(() => rewriteSchedule(ctx, managed(ctx, actor, workspaceId, id).w, id, input))
}

export function rewriteSchedule(ctx: Ctx, w: WorkspaceRow, id: string, input: ScheduleInput): void {
  const { name, rrule, nextFireAt } = checkSchedule(ctx, w, input)
  ctx.db.run(
    `UPDATE schedules SET name = ?, mode = ?, prompt = ?, credential_ids = ?, mcp_server_ids = ?, rrule = ?, dtstart = ?, tzid = ?, max_runtime_min = ?, enabled = ?, next_fire_at = coalesce(?, next_fire_at) WHERE id = ?`,
    name,
    input.mode,
    input.prompt,
    JSON.stringify(input.credentialIds),
    JSON.stringify(input.mcpServerIds),
    rrule,
    input.dtstart,
    input.tzid,
    input.maxRuntimeMin,
    input.enabled ? 1 : 0,
    nextFireAt,
    id,
  )
  revalidate(ctx)
}

export function deleteSchedule(ctx: Ctx, actor: UserRow, workspaceId: string, id: string, abortActive: boolean): void {
  ctx.db.tx(() => {
    const { row } = managed(ctx, actor, workspaceId, id)
    const active = row.active_session_id ? getSession(ctx, row.active_session_id) : undefined
    if (active && !isTerminal(active.status)) {
      if (!abortActive)
        throw new ApiError(409, "schedule_running", "A run of this schedule is in progress. Deleting the schedule will abort it.", { sessionId: active.id })
      abortSession(ctx, active.id, "schedule_deleted")
    }
    ctx.db.run("DELETE FROM schedules WHERE id = ?", id)
    const changes = ctx.db.all<{ id: string }>(
      "SELECT id FROM approvals WHERE kind = 'schedule_register' AND status = 'pending' AND payload ->> '$.schedule.scheduleId' = ?",
      id,
    )
    for (const approval of changes) voidApproval(ctx, approval.id, "schedule_deleted")
    revalidate(ctx)
  })
}

function sinceRunBefore(row: ScheduleRow): number {
  try {
    const due = new Date(row.next_fire_at)
    const before = recurrence(row).previous(due)
    return before ? due.getTime() - before.epochMilliseconds : Infinity
  } catch {
    return Infinity
  }
}

function skipReason(ctx: Ctx, row: ScheduleRow, w: WorkspaceRow | undefined): string | null {
  if (!w || ctx.runtime.deletingWorkspaces.has(w.id)) return "its workspace is gone"
  const minimum = ctx.config.limits.min_schedule_interval_min
  if (sinceRunBefore(row) < minimum * 60_000) return `the repeat rule puts it less than ${minimum} minutes after the run before it`
  const active = row.active_session_id ? getSession(ctx, row.active_session_id) : undefined
  if (active && !isTerminal(active.status))
    return active.status === "awaiting_approval" ? "the previous run is waiting for a decision" : "the previous run is still going"
  if (w.config_invalid) return "the workspace needs attention from an admin"
  if (!scheduleAuthorized(ctx, w)) return "the workspace has no active admin"
  try {
    assertMountable(ctx, w, json(row.credential_ids), json(row.mcp_server_ids))
  } catch (error) {
    if (error instanceof ApiError) return error.message
    throw error
  }
  return null
}

function fire(ctx: Ctx, id: string, now: Date): void {
  ctx.db.tx(() => {
    const row = getSchedule(ctx, id)
    if (!row?.enabled || row.next_fire_at > now.toISOString()) return
    let next: Date | undefined
    let broken = false
    try {
      ;[next] = firingsAfter(row, now, 1)
    } catch (error) {
      if (!(error instanceof ApiError)) throw error
      if (error instanceof OutOfTime)
        return void ctx.db.run(
          "UPDATE schedules SET last_skip_at = ?, last_skip_reason = ? WHERE id = ?",
          now.toISOString(),
          "its next run time could not be worked out in time; it will be tried again shortly",
          id,
        )
      broken = true
    }
    ctx.db.run("UPDATE schedules SET next_fire_at = coalesce(?, next_fire_at), enabled = ? WHERE id = ?", next?.toISOString() ?? null, next ? 1 : 0, id)
    const w = getWorkspace(ctx, row.workspace_id)
    const skipped = broken ? "its repeat rule could not be worked out, so it was switched off" : skipReason(ctx, row, w)
    if (skipped || !w) return void ctx.db.run("UPDATE schedules SET last_skip_at = ?, last_skip_reason = ? WHERE id = ?", now.toISOString(), skipped, id)
    const sessionId = newId("s")
    const stamp = now.toISOString()
    ctx.db.run(
      `INSERT INTO sessions (id, workspace_id, schedule_id, is_scheduled, schedule_prompt, entry_mode, mode, status, title, approved_credential_ids, approved_mcp_server_ids,
         budget_usd, max_turns, max_runtime_min, created, updated)
       VALUES (?, ?, ?, 1, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?, ?)`,
      sessionId,
      w.id,
      row.id,
      row.prompt,
      row.mode === "plan" ? "plan" : "direct_execution",
      row.mode,
      row.name,
      row.credential_ids,
      row.mcp_server_ids,
      Math.min(w.default_session_usd ?? ctx.config.limits.default_session_usd, w.daily_usd),
      w.default_max_turns ?? ctx.config.limits.default_max_turns,
      row.max_runtime_min,
      stamp,
      stamp,
    )
    ctx.db.run("UPDATE schedules SET active_session_id = ?, last_fire_at = ?, last_skip_at = NULL, last_skip_reason = NULL WHERE id = ?", sessionId, stamp, id)
    ctx.db.after(() => ctx.runtime.dispatch(sessionId))
  })
}

export function tickSchedules(ctx: Ctx, now = new Date()): void {
  if (existsSync(ctx.paths.paused)) return
  for (const { id } of ctx.db.all<{ id: string }>(
    "SELECT id FROM schedules WHERE enabled = 1 AND next_fire_at <= ? ORDER BY next_fire_at",
    now.toISOString(),
  )) {
    try {
      fire(ctx, id, now)
    } catch (error) {
      console.error(`hortusd: schedule ${id} could not be dispatched`, error)
    }
  }
}

function upcoming(row: ScheduleRow): string[] {
  try {
    return row.enabled ? nextRuns(row) : []
  } catch {
    return []
  }
}

export const nextRuns = (spec: ScheduleSpec) => firingsAfter(spec, new Date(), 5).map((firing) => firing.toISOString())

export function scheduleView(row: ScheduleRow): Schedule {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    createdByUserId: row.created_by_user_id,
    name: row.name,
    mode: row.mode,
    prompt: row.prompt,
    credentialIds: json(row.credential_ids),
    mcpServerIds: json(row.mcp_server_ids),
    rrule: row.rrule,
    dtstart: row.dtstart,
    tzid: row.tzid,
    maxRuntimeMin: row.max_runtime_min,
    enabled: !!row.enabled,
    activeSessionId: row.active_session_id,
    lastFireAt: row.last_fire_at,
    lastSkip: row.last_skip_at ? { at: row.last_skip_at, reason: row.last_skip_reason ?? "" } : null,
    upcoming: upcoming(row),
  }
}
