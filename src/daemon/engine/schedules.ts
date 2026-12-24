import { existsSync } from "node:fs"
import { RRuleTemporal } from "rrule-temporal"
import { Temporal } from "temporal-polyfill"

import type { CheckConfig, CheckKind, Schedule, ScheduleSpec, Settings } from "../../shared/model.ts"
import type { Ctx } from "../context.ts"
import { scheduleAuthorized } from "../core/access.ts"
import { accessibleWorkspace, administeredWorkspace, getLabeled, getWorkspace, usable } from "../core/acl.ts"
import { applyChange, cancelChangeRequests, type ApprovedChange } from "../core/change-requests.ts"
import { getDataSource } from "../core/data-sources.ts"
import { envCollision } from "../core/resources.ts"
import { revalidate } from "../core/revalidate.ts"
import { abortSession, getSession, isTerminal } from "../core/sessions.ts"
import { newId, nowIso, sha256hex } from "../crypto.ts"
import { json } from "../db/index.ts"
import type { ScheduleRow, SessionRow, UserRow, WorkspaceRow } from "../db/rows.ts"
import { ApiError, conflict, invalid, notFound } from "../errors.ts"
import { getSite } from "../web/sites.ts"
import { tickCheck } from "./checks.ts"
import { forgetCheckSchedule } from "./checkvm.ts"
import { assertMountable, MAX_PLAN_BYTES } from "./mounts.ts"

export type RuleSpec = { rrule: string; dtstart: string; tzid: string }
type CheckField =
  | "checkKind"
  | "checkCommand"
  | "checkCwd"
  | "checkTimeoutS"
  | "checkCredentialIds"
  | "checkConfig"
  | "checkWebSiteId"
  | "checkDataSourceId"
  | "triggerAfterFailures"
  | "cooldownMin"
  | "retriggerPolicy"
  | "maxTriggersPerDay"
export type ScheduleInput = Omit<ScheduleSpec, CheckField> & Partial<Pick<ScheduleSpec, CheckField>> & { enabled: boolean }
type FullInput = ScheduleSpec & { enabled: boolean }

export const CHECK_DEFAULTS: Pick<ScheduleSpec, CheckField> = {
  checkKind: "none",
  checkCommand: "",
  checkCwd: ".",
  checkTimeoutS: 30,
  checkCredentialIds: [],
  checkConfig: null,
  checkWebSiteId: null,
  checkDataSourceId: null,
  triggerAfterFailures: 1,
  cooldownMin: 15,
  retriggerPolicy: "cooldown",
  maxTriggersPerDay: 20,
}

const LOOKAHEAD = 2000
const WORK_BUDGET_MS = 100
const MAX_CANDIDATES = 10_000
const LAST_RUN_MS = Date.UTC(9999, 11, 31)
const TOO_SLOW = "That repeat rule takes too long to work out. Use a simpler one."
const MAX_COUNT = 1000
const STAGGER_BELOW_MS = 5 * 60_000
const STAGGER_SPREAD_S = 50
const MAX_COMMAND_BYTES = 4096
const MAX_CONFIG_BYTES = 4096
const MAX_PATH_BYTES = 2048
const MAX_QUERY_BYTES = 512
const hasControl = (text: string) => [...text].some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f)

function cpuMs(): number {
  const { user, system } = process.threadCpuUsage()
  return (user + system) / 1000
}

export class OutOfTime extends ApiError {
  constructor() {
    super(400, "invalid", TOO_SLOW)
  }
}

function recurrence(spec: RuleSpec): RRuleTemporal {
  if (/FREQ=SECONDLY/i.test(spec.rrule)) throw invalid("Schedules can't repeat every second. Use FREQ=MINUTELY or a longer repeat.")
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

export function firingsAfter(spec: RuleSpec, after: Date, count: number): Date[] {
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

export const hasCheck = (kind: CheckKind) => kind !== "none"
const minimumMinutes = (ctx: Ctx, kind: CheckKind) => (hasCheck(kind) ? ctx.config.limits.min_check_interval_min : ctx.config.limits.min_schedule_interval_min)

function shortestGap(firings: Date[]): number {
  let gap = Infinity
  for (let i = 1; i < firings.length; i++) gap = Math.min(gap, firings[i]!.getTime() - firings[i - 1]!.getTime())
  return gap
}

export function staggerMs(row: Pick<ScheduleRow, "id" | "rrule" | "dtstart" | "tzid">): number {
  try {
    if (shortestGap(firingsAfter(row, new Date(), 10)) >= STAGGER_BELOW_MS) return 0
  } catch {
    return 0
  }
  return (Number.parseInt(sha256hex(row.id).slice(0, 8), 16) % STAGGER_SPREAD_S) * 1000
}

export function nextFiring(row: Pick<ScheduleRow, "id" | "rrule" | "dtstart" | "tzid">, after: Date, stagger = staggerMs(row)): Date | undefined {
  const [next] = firingsAfter(row, new Date(after.getTime() - stagger), 1)
  return next && new Date(next.getTime() + stagger)
}

function firstFiring(ctx: Ctx, spec: RuleSpec & { checkKind: CheckKind }, now: Date, enabled: boolean): Date | undefined {
  const firings = firingsAfter(spec, now, LOOKAHEAD)
  if (!firings.length && enabled) throw invalid("That schedule would never run again. Check the start time and the repeat rule.")
  const minimum = minimumMinutes(ctx, spec.checkKind)
  if (enabled && shortestGap(firings) < minimum * 60_000) {
    throw invalid(
      hasCheck(spec.checkKind)
        ? `Schedules with a check can run at most once every ${minimum} minute${minimum === 1 ? "" : "s"}.`
        : `Schedules without a check can run at most once every ${minimum} minute${minimum === 1 ? "" : "s"}.${minimumMinutes(ctx, "command") < minimum ? " Add a check to run more often." : ""}`,
    )
  }
  return firings[0]
}

const bytes = (text: string) => Buffer.byteLength(text)

function statusRange(config: CheckConfig): [number, number] {
  const [low, high] = config.expectStatus ?? [200, 299]
  if (!(low >= 100 && high <= 599 && low <= high)) throw invalid("Expected status codes must be between 100 and 599, lowest first.")
  return [low, high]
}

function substrings(config: CheckConfig): { expect_substring?: string; fail_substring?: string } {
  const expect = config.expectSubstring ?? ""
  const fail = config.failSubstring ?? ""
  if (bytes(expect) > 1024 || bytes(fail) > 1024) throw invalid("Text to look for can be up to 1 KB.")
  return { ...(expect ? { expect_substring: expect } : {}), ...(fail ? { fail_substring: fail } : {}) }
}

export function checkUrlProblem(ctx: Ctx, raw: string): string | null {
  let url: URL
  try {
    url = new URL(raw.trim())
  } catch {
    return "Enter a full web address, such as https://api.example.com/health."
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return "The address must start with http:// or https://."
  if (!url.hostname) return "The address needs a host name."
  if (url.username || url.password)
    return "Don't put a user name or password in the address. For checks that need to sign in, use a command check with a credential."
  const base = ctx.config.web.base_domain
  const host = url.hostname.toLowerCase().replace(/\.$/, "")
  if (base && (host === base || host.endsWith(`.${base}`))) {
    return `Web address checks can't reach ${base} or names under it, because this server uses them for web apps. For one of those, use a web app health check instead.`
  }
  return null
}

export function checkPathProblem(path: string): string | null {
  if (!path.startsWith("/")) return "The path must start with /."
  if (bytes(path) > MAX_PATH_BYTES) return "The path can be up to 2 KB."
  if (/\s/.test(path) || hasControl(path)) return "The path can't contain spaces or control characters."
  return null
}

export function checkQueryProblem(query: string): string | null {
  if (bytes(query) > MAX_QUERY_BYTES) return "Search words can be up to 512 bytes."
  if (hasControl(query)) return "Search words can't contain control characters."
  return null
}

function storedConfig(ctx: Ctx, kind: CheckKind, config: CheckConfig | null): string | null {
  const given = config ?? {}
  let stored: Record<string, unknown>
  if (kind === "http") {
    const url = (given.url ?? "").trim()
    const problem = checkUrlProblem(ctx, url)
    if (problem) throw invalid(problem)
    const method = given.method ?? "GET"
    const texts = substrings(given)
    if (method === "HEAD" && Object.keys(texts).length) throw invalid("A HEAD request has no body, so it can't look for text. Use GET instead.")
    stored = { url, method, expect_status: statusRange(given), ...texts }
  } else if (kind === "web_site") {
    const path = given.path || "/"
    const problem = checkPathProblem(path)
    if (problem) throw invalid(problem)
    stored = { path, expect_status: statusRange(given), ...substrings(given) }
  } else if (kind === "data_source") {
    const query = (given.query ?? "").trim()
    const problem = checkQueryProblem(query)
    if (problem) throw invalid(problem)
    stored = { query }
  } else return null
  const text = JSON.stringify(stored)
  if (bytes(text) > MAX_CONFIG_BYTES) throw invalid("The check settings are too long. Shorten the address or the text to look for.")
  return text
}

export type StoredCheckConfig = {
  url?: string
  method?: "GET" | "HEAD"
  path?: string
  expect_status?: [number, number]
  expect_substring?: string
  fail_substring?: string
  query?: string
}

export function checkConfigView(kind: CheckKind, stored: string | null): CheckConfig | null {
  if (!stored) return null
  const c = json<StoredCheckConfig>(stored)
  const texts = { expectStatus: c.expect_status ?? [200, 299], expectSubstring: c.expect_substring ?? "", failSubstring: c.fail_substring ?? "" }
  if (kind === "http") return { url: c.url ?? "", method: c.method ?? "GET", ...texts }
  if (kind === "web_site") return { path: c.path ?? "/", ...texts }
  if (kind === "data_source") return { query: c.query ?? "" }
  return null
}

function checkCwd(raw: string): string {
  const cwd = raw.trim() || "."
  if (cwd.startsWith("/") || cwd.includes("\\") || cwd.includes("\0") || cwd.split("/").includes(".."))
    throw invalid("The folder to run in must be a path inside the workspace, such as . or scripts.")
  return cwd
}

function counter(value: number, what: string, min: number): number {
  if (!Number.isInteger(value) || value < min) throw invalid(`${what} must be a whole number of at least ${min}.`)
  return value
}

export type ScheduleColumns = {
  name: string
  mode: ScheduleRow["mode"]
  prompt: string | null
  credential_ids: string
  mcp_server_ids: string
  check_kind: CheckKind
  check_command: string | null
  check_cwd: string
  check_timeout_s: number
  check_credential_ids: string
  check_config: string | null
  check_web_site_id: string | null
  check_data_source_id: string | null
  trigger_after_failures: number
  cooldown_min: number
  retrigger_policy: ScheduleRow["retrigger_policy"]
  max_triggers_per_day: number
  rrule: string
  dtstart: string
  tzid: string
  max_runtime_min: number
  enabled: number
}

function checkResources(ctx: Ctx, w: WorkspaceRow, input: FullInput, check: CheckKind): Pick<ScheduleColumns, "check_web_site_id" | "check_data_source_id"> {
  let siteId: string | null = null
  let dataSourceId: string | null = null
  if (check === "web_site") {
    siteId = input.checkWebSiteId
    const site = siteId ? getSite(ctx, siteId) : undefined
    if (siteId && site?.workspace_id !== w.id) throw invalid("Choose a web app in this workspace to check.")
    if (input.enabled && !ctx.config.web.base_domain)
      throw invalid(
        "Web hosting is turned off on this hortus server, so web app checks can't run. Choose another kind of check, or save the schedule switched off.",
      )
    if (input.enabled && !siteId) throw invalid("Choose a web app in this workspace to check.")
  }
  if (check === "data_source") {
    dataSourceId = input.checkDataSourceId
    const dataSource = dataSourceId ? getDataSource(ctx, dataSourceId) : undefined
    if (!dataSource && (input.enabled || dataSourceId)) throw invalid("Choose a data source to watch.")
    if (dataSource?.kind === "workspace_logs")
      throw invalid("Past sessions can't be watched: every run would add a new entry and start itself again. Choose another data source.")
    if (dataSource && input.enabled && !usable(ctx, w, "data_source", dataSource.id))
      throw invalid(`Data source "${dataSource.name}" must be turned on for this workspace and readable by all its members.`)
    if (input.retriggerPolicy !== "cooldown" || input.triggerAfterFailures !== 1)
      throw invalid(
        'A data source check acts on every batch of new items. Set "Act after" (trigger_after_failures) to 1 and choose "Wait between actions" (retrigger_policy cooldown).',
      )
  }
  return { check_web_site_id: siteId, check_data_source_id: dataSourceId }
}

function checkCredentialIds(ctx: Ctx, w: WorkspaceRow, input: FullInput, check: CheckKind): string[] {
  const ids = check === "command" ? [...new Set(input.checkCredentialIds)] : []
  if (!ids.length) return []
  if (input.enabled)
    for (const id of ids)
      if (!usable(ctx, w, "credential", id))
        throw conflict(
          `${getLabeled(ctx, "credential", id)?.name ?? "A check credential"} is no longer available in this workspace. Turn it back on for the workspace or remove it from the check.`,
        )
  const clash = envCollision(ctx, ids)
  if (clash)
    throw conflict(`Credentials "${clash.names[0]}" and "${clash.names[1]}" both set ${clash.key}, so the check can't use them together. Remove one of them.`)
  return ids
}

export function checkSchedule(ctx: Ctx, w: WorkspaceRow, given: ScheduleInput, now = new Date()): ScheduleColumns & { nextFireAt: string | null } {
  const input: FullInput = { ...CHECK_DEFAULTS, ...given }
  const name = input.name.trim()
  if (!name || name.length > 64) throw invalid("Give the schedule a name (up to 64 characters).")
  const check = input.checkKind
  const script = input.mode === "script"
  if (script && !hasCheck(check)) throw invalid('"Notify only" (mode script) needs a check: choose what to check, or let the agent run instead.')
  const prompt = input.prompt.trim() ? input.prompt : ""
  if (script && prompt) throw invalid('"Notify only" (mode script) schedules don\'t start the agent, so leave the prompt empty.')
  if (!script && !prompt) throw invalid("Write what the scheduled run should do.")
  if (bytes(input.prompt) > MAX_PLAN_BYTES) throw invalid("Schedule prompts can be up to 32 KB.")
  const credentialIds = input.mode === "execution" ? input.credentialIds : []
  const mcpServerIds = input.mode === "execution" ? input.mcpServerIds : []
  if (input.mode === "plan" && (input.credentialIds.length || input.mcpServerIds.length))
    throw invalid("A schedule that starts in Plan mode can't have credentials or connectors; the plan requests them for approval.")
  if (script && (input.credentialIds.length || input.mcpServerIds.length))
    throw invalid("\"Notify only\" (mode script) schedules don't start the agent, so they can't use credentials or connectors. Remove them.")
  if (input.enabled) assertMountable(ctx, w, credentialIds, mcpServerIds)
  let command: string | null = null
  if (check === "command") {
    if (!input.checkCommand.trim()) throw invalid("Enter the command the check runs.")
    if (bytes(input.checkCommand) > MAX_COMMAND_BYTES) throw invalid("The check command can be up to 4 KB.")
    if (input.checkCommand.includes("\0")) throw invalid("The check command can't contain NUL characters.")
    command = input.checkCommand
  }
  const hasTimeout = check === "command" || check === "http" || check === "web_site"
  if (hasTimeout && !(Number.isInteger(input.checkTimeoutS) && input.checkTimeoutS >= 5 && input.checkTimeoutS <= 300))
    throw invalid("The check timeout must be between 5 and 300 seconds.")
  const triggers = hasCheck(check)
    ? {
        trigger_after_failures: counter(input.triggerAfterFailures, '"Act after" (trigger_after_failures)', 1),
        cooldown_min: counter(input.cooldownMin, "The wait between actions (cooldown_min)", 0),
        retrigger_policy: input.retriggerPolicy,
        max_triggers_per_day: counter(input.maxTriggersPerDay, "The number of actions per day (max_triggers_per_day)", 1),
      }
    : {
        trigger_after_failures: CHECK_DEFAULTS.triggerAfterFailures,
        cooldown_min: CHECK_DEFAULTS.cooldownMin,
        retrigger_policy: CHECK_DEFAULTS.retriggerPolicy,
        max_triggers_per_day: CHECK_DEFAULTS.maxTriggersPerDay,
      }
  const resources = checkResources(ctx, w, input, check)
  const rrule = input.rrule.trim().replace(/^RRULE:/i, "")
  const next = firstFiring(ctx, { ...input, rrule, checkKind: check }, now, input.enabled)
  return {
    name,
    mode: input.mode,
    prompt: script ? null : input.prompt,
    credential_ids: JSON.stringify(credentialIds),
    mcp_server_ids: JSON.stringify(mcpServerIds),
    check_kind: check,
    check_command: command,
    check_cwd: check === "command" ? checkCwd(input.checkCwd) : ".",
    check_timeout_s: hasTimeout ? input.checkTimeoutS : 30,
    check_credential_ids: JSON.stringify(checkCredentialIds(ctx, w, input, check)),
    check_config: storedConfig(ctx, check, input.checkConfig),
    ...resources,
    ...triggers,
    rrule,
    dtstart: input.dtstart,
    tzid: input.tzid,
    max_runtime_min: input.maxRuntimeMin,
    enabled: input.enabled ? 1 : 0,
    nextFireAt: next?.toISOString() ?? null,
  }
}

export const getSchedule = (ctx: Ctx, id: string) => ctx.db.get<ScheduleRow>("SELECT * FROM schedules WHERE id = ?", id)

function managed(ctx: Ctx, actor: UserRow, workspaceId: string, id: string): { row: ScheduleRow; w: WorkspaceRow } {
  const row = getSchedule(ctx, id)
  if (row?.workspace_id !== workspaceId) throw notFound("Schedule")
  return { row, w: administeredWorkspace(ctx, actor, row.workspace_id) }
}

export function visibleSchedule(ctx: Ctx, actor: UserRow, workspaceId: string, id: string): { row: ScheduleRow; w: WorkspaceRow } {
  const w = accessibleWorkspace(ctx, actor, workspaceId)
  const row = getSchedule(ctx, id)
  if (row?.workspace_id !== w.id) throw notFound("Schedule")
  return { row, w }
}

export function requireFreeName(ctx: Ctx, workspaceId: string, name: string, id: string | null): void {
  const other = ctx.db.get<ScheduleRow>("SELECT * FROM schedules WHERE workspace_id = ? AND name = ? AND id IS NOT ?", workspaceId, name, id)
  if (other) throw conflict(`Another schedule in this workspace is already named "${name}". Choose a different name.`)
}

export const cursorNow = () => JSON.stringify({ updated: nowIso(), id: 0 })

function withStagger(id: string, columns: ScheduleColumns & { nextFireAt: string | null }): string | null {
  if (!columns.nextFireAt) return null
  const stagger = staggerMs({ id, ...columns })
  return stagger ? (nextFiring({ id, ...columns }, new Date(), stagger)?.toISOString() ?? columns.nextFireAt) : columns.nextFireAt
}

export function insertSchedule(ctx: Ctx, w: WorkspaceRow, creatorId: string, input: ScheduleInput): string {
  const { nextFireAt, ...columns } = checkSchedule(ctx, w, input)
  requireFreeName(ctx, w.id, columns.name, null)
  const id = newId("sch")
  const row = {
    id,
    workspace_id: w.id,
    created_by_user_id: creatorId,
    ...columns,
    check_cursor: columns.check_kind === "data_source" ? cursorNow() : null,
    next_fire_at: withStagger(id, { ...columns, nextFireAt }) ?? nowIso(),
    created: nowIso(),
  }
  const keys = Object.keys(row)
  ctx.db.run(`INSERT INTO schedules (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`, ...Object.values(row))
  return id
}

export function createSchedule(ctx: Ctx, actor: UserRow, workspaceId: string, input: ScheduleInput): string {
  return ctx.db.tx(() => insertSchedule(ctx, administeredWorkspace(ctx, actor, workspaceId), actor.id, input))
}

export function updateSchedule(ctx: Ctx, actor: UserRow, workspaceId: string, id: string, input: ScheduleInput, abortActive = false): void {
  ctx.db.tx(() => {
    const { row, w } = managed(ctx, actor, workspaceId, id)
    changeSchedule(ctx, w, row, input, abortActive)
  })
}

const CHECK_COLUMNS = [
  "check_kind",
  "check_command",
  "check_cwd",
  "check_timeout_s",
  "check_credential_ids",
  "check_config",
  "check_web_site_id",
  "check_data_source_id",
] as const

function releaseCheckSecrets(ctx: Ctx, before: ScheduleRow, after?: Pick<ScheduleRow, "enabled" | "check_credential_ids">): void {
  if (!json<string[]>(before.check_credential_ids).length) return
  if (after?.enabled && after.check_credential_ids === before.check_credential_ids) return
  ctx.db.after(() => forgetCheckSchedule(ctx, before.workspace_id, before.id))
}

export function activeRun(ctx: Ctx, row: Pick<ScheduleRow, "active_session_id">): SessionRow | undefined {
  const active = row.active_session_id ? getSession(ctx, row.active_session_id) : undefined
  return active && !isTerminal(active.status) ? active : undefined
}

export const noActiveAdmin = (ctx: Ctx, w: WorkspaceRow) => (scheduleAuthorized(ctx, w) ? null : "the workspace has no active admin")

export function changeSchedule(
  ctx: Ctx,
  w: WorkspaceRow,
  current: ScheduleRow,
  input: ScheduleInput,
  abortActive: boolean,
  approved?: ApprovedChange<Settings<ScheduleSpec>>,
): void {
  const { nextFireAt, ...columns } = checkSchedule(ctx, w, input)
  requireFreeName(ctx, w.id, columns.name, current.id)
  const target = { what: "schedule", id: current.id, revision: current.revision } as const
  const settings = { before: scheduleSettings(current), after: scheduleSettings(columns) }
  applyChange(ctx, target, settings, () => writeSchedule(ctx, w, current, { ...columns, nextFireAt }, abortActive), approved)
}

function writeSchedule(
  ctx: Ctx,
  w: WorkspaceRow,
  current: ScheduleRow,
  { nextFireAt, ...columns }: ScheduleColumns & { nextFireAt: string | null },
  abortActive: boolean,
): void {
  const { id } = current
  if (columns.mode === "script" && current.mode !== "script") {
    const active = activeRun(ctx, current)
    if (active) {
      if (!abortActive)
        throw new ApiError(
          409,
          "schedule_running",
          'A run of this schedule is in progress, and "Notify only" schedules don\'t run the agent. Stop the run or wait for it to finish, then try again.',
          { sessionId: active.id },
        )
      abortSession(ctx, active.id, "schedule_updated")
    }
  }
  const checkChanged = CHECK_COLUMNS.some((column) => columns[column] !== current[column])
  const enabling = !current.enabled && !!columns.enabled
  const resetCounters = checkChanged || enabling || columns.check_kind === "none"
  const clearError = resetCounters || columns.credential_ids !== current.credential_ids || columns.mcp_server_ids !== current.mcp_server_ids
  const query = (row: { check_config: string | null }) => (row.check_config ? json<StoredCheckConfig>(row.check_config).query : undefined)
  const resetCursor =
    columns.check_kind === "data_source" &&
    (enabling || current.check_kind !== "data_source" || current.check_data_source_id !== columns.check_data_source_id || query(current) !== query(columns))
  const next = withStagger(id, { ...columns, nextFireAt })
  const updates: Record<string, string | number | null> = {
    ...columns,
    revision: current.revision + 1,
    next_fire_at: next ?? current.next_fire_at,
    check_cursor: columns.check_kind !== "data_source" ? null : resetCursor ? cursorNow() : current.check_cursor,
    ...(resetCounters ? { consecutive_failures: 0, consecutive_check_errors: 0, triggered_since_ok: 0 } : {}),
    ...(clearError ? { last_error: null } : {}),
    ...(columns.check_kind === "none" ? { last_check_at: null, last_check_status: null } : {}),
  }
  ctx.db.run(`UPDATE schedules SET ${Object.keys(updates).map((key) => `${key} = ?`)} WHERE id = ?`, ...Object.values(updates), id)
  ctx.db.after(() => ctx.runtime.cancelScheduleCheck(id))
  releaseCheckSecrets(ctx, current, columns)
  revalidate(ctx)
}

export function deleteSchedule(ctx: Ctx, actor: UserRow, workspaceId: string, id: string, abortActive: boolean): void {
  ctx.db.tx(() => {
    const { row } = managed(ctx, actor, workspaceId, id)
    const active = activeRun(ctx, row)
    if (active) {
      if (!abortActive)
        throw new ApiError(409, "schedule_running", "A run of this schedule is in progress. Stop the run or wait for it to finish, then delete the schedule.", {
          sessionId: active.id,
        })
      abortSession(ctx, active.id, "schedule_deleted")
    }
    ctx.db.run("DELETE FROM schedules WHERE id = ?", id)
    cancelChangeRequests(ctx, "schedule", id, "deleted")
    ctx.db.after(() => ctx.runtime.cancelScheduleCheck(id))
    releaseCheckSecrets(ctx, row)
    revalidate(ctx)
  })
}

function sinceRunBefore(row: ScheduleRow, stagger: number): number {
  try {
    const due = new Date(new Date(row.next_fire_at).getTime() - stagger)
    const before = recurrence(row).previous(due)
    return before ? due.getTime() - before.epochMilliseconds : Infinity
  } catch {
    return Infinity
  }
}

export function intervalProblem(ctx: Ctx, row: ScheduleRow, stagger: number): string | null {
  const minimum = minimumMinutes(ctx, row.check_kind)
  return sinceRunBefore(row, stagger) < minimum * 60_000
    ? `the repeat rule puts it less than ${minimum} minute${minimum === 1 ? "" : "s"} after the run before it`
    : null
}

export const isPaused = (ctx: Ctx) => existsSync(ctx.paths.paused)

type LaunchBlocker = {
  reason: "workspace_deleted" | "config_invalid" | "schedule_unauthorized" | "credential_revoked" | "resource_revoked"
  text: string
}

export function launchBlocker(ctx: Ctx, row: Pick<ScheduleRow, "credential_ids" | "mcp_server_ids">, w: WorkspaceRow | undefined): LaunchBlocker | null {
  if (!w || ctx.runtime.deletingWorkspaces.has(w.id)) return { reason: "workspace_deleted", text: "its workspace is being deleted" }
  if (w.config_invalid) return { reason: "config_invalid", text: "the workspace needs attention from an admin" }
  const unauthorized = noActiveAdmin(ctx, w)
  if (unauthorized) return { reason: "schedule_unauthorized", text: unauthorized }
  const credentialIds = json<string[]>(row.credential_ids)
  try {
    assertMountable(ctx, w, credentialIds, json(row.mcp_server_ids))
  } catch (error) {
    if (!(error instanceof ApiError)) throw error
    const reason = credentialIds.some((id) => !usable(ctx, w, "credential", id)) ? "credential_revoked" : "resource_revoked"
    return { reason, text: error.message.replace(/\.$/, "") }
  }
  return null
}

function skipReason(ctx: Ctx, row: ScheduleRow, w: WorkspaceRow | undefined, stagger: number): string | null {
  const interval = w && intervalProblem(ctx, row, stagger)
  if (interval) return interval
  const active = activeRun(ctx, row)
  if (active) return active.status === "awaiting_approval" ? "the previous run is waiting for a decision" : "the previous run is still going"
  return launchBlocker(ctx, row, w)?.text ?? null
}

export function insertScheduledSession(ctx: Ctx, row: ScheduleRow, w: WorkspaceRow, stamp: string): string {
  const sessionId = newId("s")
  ctx.db.run(
    `INSERT INTO sessions (id, workspace_id, schedule_id, is_scheduled, schedule_prompt, entry_mode, mode, status, title, approved_credential_ids, approved_mcp_server_ids,
       budget_usd, max_runtime_min, created, updated)
     VALUES (?, ?, ?, 1, ?, ?, ?, 'queued', ?, ?, ?, ?, ?, ?, ?)`,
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
    row.max_runtime_min,
    stamp,
    stamp,
  )
  return sessionId
}

export const recordSkip = (ctx: Ctx, id: string, at: string, reason: string) =>
  ctx.db.run("UPDATE schedules SET last_skip_at = ?, last_skip_reason = ? WHERE id = ?", at, reason, id)

export type Due = { row: ScheduleRow; w: WorkspaceRow; stagger: number }

export function advance(ctx: Ctx, id: string, now: Date): Due | null {
  const row = getSchedule(ctx, id)
  if (!row?.enabled || row.next_fire_at > now.toISOString()) return null
  const stagger = staggerMs(row)
  let next: Date | undefined
  try {
    next = nextFiring(row, now, stagger)
  } catch (error) {
    if (!(error instanceof ApiError)) throw error
    if (error instanceof OutOfTime) {
      recordSkip(ctx, id, now.toISOString(), "its next run time could not be worked out in time; it will be tried again shortly")
      return null
    }
    ctx.db.run("UPDATE schedules SET enabled = 0 WHERE id = ?", id)
    cancelChangeRequests(ctx, "schedule", id)
    recordSkip(ctx, id, now.toISOString(), "its repeat rule could not be worked out, so it was switched off")
    return null
  }
  ctx.db.run("UPDATE schedules SET next_fire_at = coalesce(?, next_fire_at), enabled = ? WHERE id = ?", next?.toISOString() ?? null, next ? 1 : 0, id)
  if (!next) cancelChangeRequests(ctx, "schedule", id)
  const w = getWorkspace(ctx, row.workspace_id)
  if (!w || ctx.runtime.deletingWorkspaces.has(w.id)) return null
  return { row, w, stagger }
}

function fire(ctx: Ctx, id: string, now: Date): void {
  ctx.db.tx(() => {
    const due = advance(ctx, id, now)
    if (!due) return
    const { row, w, stagger } = due
    const skipped = skipReason(ctx, row, w, stagger)
    if (skipped) return recordSkip(ctx, id, now.toISOString(), skipped)
    const stamp = now.toISOString()
    const sessionId = insertScheduledSession(ctx, row, w, stamp)
    ctx.db.run("UPDATE schedules SET active_session_id = ?, last_fire_at = ?, last_skip_at = NULL, last_skip_reason = NULL WHERE id = ?", sessionId, stamp, id)
    ctx.db.after(() => ctx.runtime.dispatch(sessionId))
  })
}

export function tickSchedules(ctx: Ctx, now = new Date()): void {
  const paused = isPaused(ctx)
  for (const { id, check_kind } of ctx.db.all<{ id: string; check_kind: CheckKind }>(
    "SELECT id, check_kind FROM schedules WHERE enabled = 1 AND next_fire_at <= ? ORDER BY next_fire_at",
    now.toISOString(),
  )) {
    try {
      if (hasCheck(check_kind)) tickCheck(ctx, id, now)
      else if (!paused) fire(ctx, id, now)
    } catch (error) {
      console.error(`hortusd: schedule ${id} could not be dispatched`, error)
    }
  }
}

export function skipMissedRuns(ctx: Ctx, now = new Date()): void {
  for (const row of ctx.db.all<ScheduleRow>("SELECT * FROM schedules WHERE enabled = 1 AND next_fire_at < ?", now.toISOString())) {
    try {
      const next = nextFiring(row, new Date(now.getTime() - 1))
      if (next) ctx.db.run("UPDATE schedules SET next_fire_at = ? WHERE id = ?", next.toISOString(), row.id)
    } catch {
      continue
    }
  }
}

function upcoming(row: ScheduleRow): string[] {
  try {
    return row.enabled ? nextRuns(row, staggerMs(row)) : []
  } catch {
    return []
  }
}

export const nextRuns = (spec: RuleSpec, stagger = 0) =>
  firingsAfter(spec, new Date(Date.now() - stagger), 5).map((firing) => new Date(firing.getTime() + stagger).toISOString())

export const todayUtc = (now = new Date()) => now.toISOString().slice(0, 10)
export const triggersToday = (row: ScheduleRow, now = new Date()) => (row.triggers_today_day === todayUtc(now) ? row.triggers_today_count : 0)

export function scheduleSettings(row: ScheduleColumns): Settings<ScheduleSpec> {
  return {
    name: row.name,
    mode: row.mode,
    prompt: row.prompt ?? "",
    credentialIds: json(row.credential_ids),
    mcpServerIds: json(row.mcp_server_ids),
    rrule: row.rrule,
    dtstart: row.dtstart,
    tzid: row.tzid,
    maxRuntimeMin: row.max_runtime_min,
    checkKind: row.check_kind,
    checkCommand: row.check_command ?? "",
    checkCwd: row.check_cwd,
    checkTimeoutS: row.check_timeout_s,
    checkCredentialIds: json(row.check_credential_ids),
    checkConfig: checkConfigView(row.check_kind, row.check_config),
    checkWebSiteId: row.check_web_site_id,
    checkDataSourceId: row.check_data_source_id,
    triggerAfterFailures: row.trigger_after_failures,
    cooldownMin: row.cooldown_min,
    retriggerPolicy: row.retrigger_policy,
    maxTriggersPerDay: row.max_triggers_per_day,
    enabled: !!row.enabled,
  }
}

export function scheduleView(row: ScheduleRow): Schedule {
  return {
    ...scheduleSettings(row),
    id: row.id,
    workspaceId: row.workspace_id,
    createdByUserId: row.created_by_user_id,
    revision: row.revision,
    activeSessionId: row.active_session_id,
    lastFireAt: row.last_fire_at,
    lastSkip: row.last_skip_at ? { at: row.last_skip_at, reason: row.last_skip_reason ?? "" } : null,
    upcoming: upcoming(row),
    consecutiveFailures: row.consecutive_failures,
    consecutiveCheckErrors: row.consecutive_check_errors,
    lastCheckAt: row.last_check_at,
    lastCheckStatus: row.last_check_status,
    lastTriggerAt: row.last_trigger_at,
    triggersToday: triggersToday(row),
    lastError: row.last_error,
  }
}
