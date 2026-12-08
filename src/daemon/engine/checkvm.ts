import { setTimeout as sleep } from "node:timers/promises"

import { capSplit, CHECK_OUTPUT_HEAD, CHECK_OUTPUT_TAIL, SYNC_TIMEOUT_MS, trimUtf8End, trimUtf8Start } from "../../shared/exec.ts"
import type { CheckSandbox, CidrRule, Confidentiality } from "../../shared/model.ts"
import { exitCodeHint, ownerProblemText, stoppedText } from "../../shared/wording.ts"
import type { Ctx } from "../context.ts"
import { getWorkspace, isMember, isSysAdmin, sandboxWorkspace, usable } from "../core/acl.ts"
import { admitWorkspaceVm } from "../core/disk.ts"
import { egressFor } from "../core/egress.ts"
import { emit } from "../core/notify.ts"
import { credentialEnv, type StorageState } from "../core/resources.ts"
import { markWorkspaceMutated } from "../core/sessions.ts"
import { openJson } from "../crypto.ts"
import { json } from "../db/index.ts"
import type { CredentialRow, ScheduleRow, UserRow, WorkspaceRow } from "../db/rows.ts"
import { ApiError, conflict, notFound } from "../errors.ts"
import { keyedLock, type Scrubber } from "../runtime.ts"
import { GuestUnresponsive } from "../vm/channel.ts"
import type { Vm } from "../vm/vm.ts"
import { changed, ownerProblem } from "../web/sandbox.ts"
import { createScrubber, envSecrets, storageSecrets } from "./scrub.ts"

export type CommandOutcome = {
  outcome: "ok" | "anomaly" | "check_error" | "skipped_vm_busy" | "skipped_quota" | "skipped_disk_low"
  exitCode: number | null
  signal: string | null
  error: string | null
  output: string
  durationMs: number
  confidentiality: Confidentiality
}

export type CommandCheckOptions = { runId: string; signal: AbortSignal; manual: boolean; ephemeral: boolean }

type Run = { scheduleId: string; abort: AbortController; reason: string | null }

export type CheckVm = {
  workspaceId: string
  state: "starting" | "running" | "draining" | "destroyed"
  vm: Vm | null
  abort: AbortController
  bootPromise: Promise<void>
  drainPromise: Promise<void> | null
  running: Set<Run>
  pushedSchedules: Map<string, { revision: number; credentialIds: string[]; stamps: string }>
  mountedCredentialIds: Set<string>
  everMountedPrivate: boolean
  scrubber: Scrubber
  since: number
  bootedAt: number
  lastUsedAt: number
  destroyReason: string | null
  idleTimer: NodeJS.Timeout | null
  onIdle: (() => void) | null
}

const MAX_ATTEMPTS = 5
const PUSH_TIMEOUT_MS = 30_000
const HOST_GRACE_MS = 5000
const QUOTA_NOTICE_MS = 30 * 60_000
const ERROR_CAP = 1000

const STOPPED = "The check was stopped before it finished."
const REVOKED = "A credential this check uses was removed or is no longer allowed in this workspace. Fix the check's credentials, then try again."
const CRASHED = "The check sandbox stopped unexpectedly. The next run starts a fresh one."
const BOOT_FAILED = "The check sandbox could not start. Try again; if it keeps failing, ask a System Admin to check the hortusd log."
const PUSH_FAILED = "The check's credentials could not be delivered to the check sandbox. The next run starts a fresh one."

class Refused extends Error {
  readonly outcome: CommandOutcome["outcome"]
  constructor(outcome: CommandOutcome["outcome"], message = "") {
    super(message)
    this.outcome = outcome
  }
}

const clearingError = () => new ApiError(409, "clearing_cache", "The cache of this workspace is being cleared. Try again in a moment.")
const poolFullError = () =>
  new ApiError(
    503,
    "check_pool_full",
    "All check sandboxes on this server are busy. Try again in a moment, or ask a System Admin to allow more check sandboxes.",
  )

function busy(manual: boolean, error: () => ApiError): never {
  throw manual ? error() : new Refused("skipped_vm_busy")
}

export const checkLock = <T>(ctx: Ctx, workspaceId: string, task: () => Promise<T> | T): Promise<T> => keyedLock(ctx.runtime.checkLocks, workspaceId, task)

export function destroyCheckVm(ctx: Ctx, workspaceId: string, reason: string): void {
  const handle = ctx.runtime.checkVms.get(workspaceId)
  if (handle) destroy(ctx, handle, reason)
}

function destroy(ctx: Ctx, handle: CheckVm, reason: string): void {
  if (handle.state === "destroyed") return
  handle.state = "destroyed"
  handle.destroyReason = reason
  if (handle.idleTimer) clearTimeout(handle.idleTimer)
  const others = reason === "unresponsive" || reason === "secret_push_failed" ? "vm_stopped" : reason
  for (const run of handle.running) run.reason ??= others
  handle.abort.abort()
  handle.vm?.destroy()
  if (ctx.runtime.checkVms.get(handle.workspaceId) === handle) ctx.runtime.checkVms.delete(handle.workspaceId)
  handle.onIdle?.()
  if (handle.vm) markWorkspaceMutated(ctx, handle.workspaceId)
  changed(ctx, handle.workspaceId)
}

function drain(ctx: Ctx, handle: CheckVm, cancelRunning = false): Promise<void> {
  if (handle.state === "starting") destroy(ctx, handle, "vm_stopped")
  if (handle.state === "destroyed") return Promise.resolve()
  if (cancelRunning) for (const run of handle.running) cancelRun(run, "vm_stopped")
  if (handle.drainPromise) return handle.drainPromise
  handle.state = "draining"
  handle.since = Date.now()
  if (handle.idleTimer) clearTimeout(handle.idleTimer)
  changed(ctx, handle.workspaceId)
  handle.drainPromise = (async () => {
    if (handle.running.size) await new Promise<void>((resolve) => (handle.onIdle = resolve))
    if (handle.state === "draining") await Promise.race([handle.vm!.exec.call("sync", {}).catch(() => {}), sleep(SYNC_TIMEOUT_MS, null, { ref: false })])
    destroy(ctx, handle, "vm_stopped")
  })()
  return handle.drainPromise
}

function cancelRun(run: Run, reason: string): void {
  run.reason ??= reason
  run.abort.abort()
}

function whenIdle(ctx: Ctx, handle: CheckVm): void {
  if (handle.running.size) return
  handle.onIdle?.()
  if (handle.state === "running") armIdle(ctx, handle)
}

function armIdle(ctx: Ctx, handle: CheckVm): void {
  if (handle.idleTimer) clearTimeout(handle.idleTimer)
  handle.idleTimer = setTimeout(() => {
    if (handle.state === "running" && !handle.running.size) void drain(ctx, handle)
  }, ctx.config.vm.check_idle_timeout_min * 60_000)
  handle.idleTimer.unref()
}

async function boot(ctx: Ctx, handle: CheckVm, w: WorkspaceRow): Promise<void> {
  try {
    const vm = await ctx.bootVm({
      kind: "check",
      share: w.fs_path,
      egress: egressFor(ctx, { allow: "workspace", workspaceId: w.id }),
      signal: handle.abort.signal,
    })
    if (handle.state !== "starting") return vm.destroy()
    handle.vm = vm
    void vm.exited.then(() => destroy(ctx, handle, "crashed"))
    handle.state = "running"
    handle.since = handle.bootedAt = handle.lastUsedAt = Date.now()
    markWorkspaceMutated(ctx, w.id)
    armIdle(ctx, handle)
    changed(ctx, w.id)
  } catch (error) {
    if (handle.state !== "starting") return
    console.error(`hortusd: the check sandbox of workspace ${w.id} could not start: ${(error as Error).message}`)
    destroy(ctx, handle, "boot_failed")
  }
}

function reserve(ctx: Ctx, w: WorkspaceRow, manual: boolean): { wait: Promise<void>; booting?: CheckVm } {
  if (ctx.runtime.checkVms.size >= ctx.config.vm.max_check) {
    const victim = [...ctx.runtime.checkVms.values()]
      .filter((handle) => handle.state === "running" && !handle.running.size)
      .sort((a, b) => a.lastUsedAt - b.lastUsedAt)[0]
    if (!victim) busy(manual, poolFullError)
    return { wait: drain(ctx, victim) }
  }
  const handle: CheckVm = {
    workspaceId: w.id,
    state: "starting",
    vm: null,
    abort: new AbortController(),
    bootPromise: Promise.resolve(),
    drainPromise: null,
    running: new Set(),
    pushedSchedules: new Map(),
    mountedCredentialIds: new Set(),
    everMountedPrivate: false,
    scrubber: createScrubber(),
    since: Date.now(),
    bootedAt: 0,
    lastUsedAt: Date.now(),
    destroyReason: null,
    idleTimer: null,
    onIdle: null,
  }
  ctx.runtime.checkVms.set(w.id, handle)
  handle.bootPromise = boot(ctx, handle, w)
  changed(ctx, w.id)
  return { wait: handle.bootPromise, booting: handle }
}

function refusal(ctx: Ctx, reason: string, schedule?: ScheduleRow): Refused {
  if (reason === "quota_exceeded") return new Refused("skipped_quota")
  if (reason === "host_disk_low") return new Refused("skipped_disk_low")
  if (reason === "cancelled") return new Refused("check_error", STOPPED)
  if (reason === "timeout" && schedule) return new Refused("check_error", timedOut(schedule))
  if (reason === "crashed") return new Refused("check_error", CRASHED)
  if (reason === "credential_revoked" && schedule) {
    const w = getWorkspace(ctx, schedule.workspace_id)
    if (w && json<string[]>(schedule.check_credential_ids).some((id) => !usable(ctx, w, "credential", id))) return new Refused("check_error", REVOKED)
  }
  return new Refused("skipped_vm_busy")
}

async function admit(ctx: Ctx, w: WorkspaceRow, manual: boolean): Promise<void> {
  const owner = ownerProblem(ctx, w)
  if (owner) throw manual ? new ApiError(409, owner, ownerProblemText(owner, "checks")) : new Refused("check_error", ownerProblemText(owner, "checks"))
  try {
    await admitWorkspaceVm(ctx, w)
  } catch (error) {
    if (manual || !(error instanceof ApiError) || (error.code !== "host_disk_low" && error.code !== "quota_exceeded")) throw error
    throw refusal(ctx, error.code)
  }
}

function afterBoot(ctx: Ctx, handle: CheckVm, manual: boolean): void {
  if (handle.state !== "destroyed") return
  if (handle.destroyReason === "boot_failed") {
    throw manual ? new ApiError(503, "check_boot_failed", BOOT_FAILED) : new Refused("check_error", BOOT_FAILED)
  }
  if (!manual) throw refusal(ctx, handle.destroyReason ?? "vm_stopped")
}

function waitFor(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal) return promise
  return Promise.race([promise, new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))])
}

async function acquire<T>(
  ctx: Ctx,
  workspaceId: string,
  manual: boolean,
  signal: AbortSignal | undefined,
  ready: (handle: CheckVm, w: WorkspaceRow) => Promise<T | null> | T | null,
): Promise<T> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    if (signal?.aborted) throw new Refused("check_error", STOPPED)
    const w = getWorkspace(ctx, workspaceId)
    if (!w) throw manual ? notFound("Workspace") : new Refused("check_error", "The workspace was deleted.")
    const admitted = !ctx.runtime.checkVms.has(w.id)
    if (admitted) await admit(ctx, w, manual)
    const step = await checkLock(ctx, w.id, async (): Promise<{ done?: T; wait?: Promise<void>; booting?: CheckVm }> => {
      if (ctx.runtime.clearingCache.has(w.id)) busy(manual, clearingError)
      const handle = ctx.runtime.checkVms.get(w.id)
      if (handle?.state === "running") {
        if (Date.now() - handle.bootedAt >= ctx.config.vm.check_max_lifetime_hours * 3_600_000) return { wait: drain(ctx, handle) }
        const done = await ready(handle, w)
        return done === null ? {} : { done }
      }
      if (handle?.state === "starting") return { wait: handle.bootPromise, booting: handle }
      if (handle) {
        if (!manual) throw new Refused("skipped_vm_busy")
        return { wait: handle.drainPromise! }
      }
      return admitted ? reserve(ctx, w, manual) : {}
    })
    if (step.done !== undefined) return step.done
    if (step.wait) await waitFor(step.wait, signal)
    if (step.booting) afterBoot(ctx, step.booting, manual)
  }
  busy(manual, poolFullError)
}

async function pushSecrets(ctx: Ctx, w: WorkspaceRow, handle: CheckVm, schedule: ScheduleRow, options: CommandCheckOptions): Promise<string | null> {
  const ids = json<string[]>(schedule.check_credential_ids).toSorted()
  if (!ids.length) return null
  const rows = ids.map((id) => (usable(ctx, w, "credential", id) ? ctx.db.get<CredentialRow>("SELECT * FROM credentials WHERE id = ?", id) : undefined))
  if (rows.some((row) => !row)) throw new Refused("check_error", REVOKED)
  const credentials = rows as CredentialRow[]
  const secretsId = options.ephemeral ? `dryrun-${options.runId}` : schedule.id
  const stamps = credentials.map((row) => `${row.id}@${row.updated}`).join(",")
  const pushed = handle.pushedSchedules.get(schedule.id)
  if (!options.ephemeral && pushed?.revision === schedule.revision && pushed.stamps === stamps) return secretsId
  const env: { key: string; value: string }[] = []
  const storage: StorageState[] = []
  for (const row of credentials) {
    handle.mountedCredentialIds.add(row.id)
    if (row.confidentiality === "PRIVATE") handle.everMountedPrivate = true
    if (row.kind === "env") {
      for (const entry of credentialEnv(ctx, row)) {
        env.push({ key: entry.key, value: entry.value })
        handle.scrubber.add(entry.key, envSecrets([entry]))
      }
    } else {
      const state = openJson<StorageState>(ctx.key, row.encrypted_blob)
      storage.push(state)
      handle.scrubber.add(row.name, storageSecrets(state))
    }
  }
  try {
    await handle.vm!.exec.call("check_secrets", { id: secretsId, env, storage }, AbortSignal.timeout(PUSH_TIMEOUT_MS))
  } catch (error) {
    if (handle.state === "destroyed" && handle.destroyReason) throw refusal(ctx, handle.destroyReason, schedule)
    console.error(`hortusd: could not deliver check credentials to the check sandbox of workspace ${w.id}: ${(error as Error).message}`)
    destroy(ctx, handle, "secret_push_failed")
    throw new Refused("check_error", PUSH_FAILED)
  }
  if (options.ephemeral) return secretsId
  const entry = { revision: schedule.revision, credentialIds: ids, stamps }
  handle.pushedSchedules.set(schedule.id, entry)
  if (pushedSecretsReleased(ctx, schedule.id, entry)) void drain(ctx, handle)
  return secretsId
}

function egressOpen(ctx: Ctx, workspaceId: string): boolean {
  const w = getWorkspace(ctx, workspaceId)
  return ctx.config.network.egress_allow_cidrs.length > 0 || json<CidrRule[]>(w?.egress_allow_cidrs ?? "[]").length > 0
}

const keepStart = (text: string, cap: number) => trimUtf8End(Buffer.from(text).subarray(0, cap)).toString("utf8")
const keepEnd = (text: string, cap: number) => {
  const bytes = Buffer.from(text)
  return trimUtf8Start(bytes.subarray(Math.max(0, bytes.length - cap))).toString("utf8")
}

function shownOutput(scrubber: Scrubber, result: { head: string; tail: string; omittedBytes: number }): string {
  if (!result.omittedBytes) return capSplit(scrubber.scrub(result.head), CHECK_OUTPUT_HEAD, CHECK_OUTPUT_TAIL)
  const [rawHead, rawTail] = scrubber.trimCut(result.head, result.tail)
  const scrubbedHead = scrubber.scrub(rawHead)
  const scrubbedTail = scrubber.scrub(rawTail)
  const head = keepStart(scrubbedHead, CHECK_OUTPUT_HEAD)
  const tail = keepEnd(scrubbedTail, CHECK_OUTPUT_TAIL)
  const bytes = (text: string) => Buffer.byteLength(text)
  const omitted =
    result.omittedBytes +
    bytes(result.head) -
    bytes(rawHead) +
    bytes(result.tail) -
    bytes(rawTail) +
    bytes(scrubbedHead) -
    bytes(head) +
    bytes(scrubbedTail) -
    bytes(tail)
  return `${head}\n...[truncated ${omitted} bytes]...\n${tail}`
}

const timedOut = (schedule: ScheduleRow) =>
  `The check ran longer than its ${schedule.check_timeout_s}-second time limit and was stopped. Raise its time limit or make the command faster.`

function judge(
  schedule: ScheduleRow,
  result: { exitCode: number | null; signal: string | null; timedOut: boolean },
): Pick<CommandOutcome, "outcome" | "error"> {
  if (result.timedOut) return { outcome: "check_error", error: timedOut(schedule) }
  if (result.exitCode === null) return { outcome: "check_error", error: `${stoppedText(result.signal)}.` }
  if (result.exitCode === 0) return { outcome: "ok", error: null }
  if (result.exitCode <= 125) return { outcome: "anomaly", error: null }
  const hint = exitCodeHint(result.exitCode)
  return { outcome: "check_error", error: `The check command exited with code ${result.exitCode}${hint ? ` (${hint})` : ""}.` }
}

async function execute(
  ctx: Ctx,
  schedule: ScheduleRow,
  options: CommandCheckOptions,
  handle: CheckVm,
  run: Run,
  secretsId: string | null,
): Promise<CommandOutcome> {
  const started = Date.now()
  const stop = () => cancelRun(run, "cancelled")
  options.signal.addEventListener("abort", stop, { once: true })
  if (options.signal.aborted) stop()
  const watchdog = setTimeout(() => cancelRun(run, "timeout"), schedule.check_timeout_s * 1000 + HOST_GRACE_MS)
  const params = { runId: options.runId, secretsId, command: schedule.check_command ?? "", cwd: schedule.check_cwd, timeoutMs: schedule.check_timeout_s * 1000 }
  let verdict: Omit<CommandOutcome, "durationMs" | "confidentiality">
  try {
    const result = await handle.vm!.exec.call("run_check", params, run.abort.signal)
    verdict = { ...judge(schedule, result), exitCode: result.exitCode, signal: result.signal, output: shownOutput(handle.scrubber, result) }
  } catch (error) {
    if (error instanceof GuestUnresponsive) destroy(ctx, handle, "unresponsive")
    const reason = run.reason ?? (handle.state === "destroyed" ? handle.destroyReason : handle.vm!.exec.isClosed() ? "crashed" : null)
    const refused = reason ? refusal(ctx, reason, schedule) : new Refused("check_error", handle.scrubber.scrub((error as Error).message).slice(0, ERROR_CAP))
    verdict = { outcome: refused.outcome, error: refused.message || null, exitCode: null, signal: null, output: "" }
  } finally {
    clearTimeout(watchdog)
    options.signal.removeEventListener("abort", stop)
  }
  const confidentiality: Confidentiality = handle.everMountedPrivate || egressOpen(ctx, handle.workspaceId) ? "PRIVATE" : "PUBLIC"
  handle.running.delete(run)
  handle.lastUsedAt = Date.now()
  if (schedule.mode === "script" || verdict.exitCode !== 0) markWorkspaceMutated(ctx, handle.workspaceId)
  if (options.ephemeral && secretsId) {
    void drain(ctx, handle)
    if (handle.state !== "destroyed")
      await Promise.race([handle.vm!.exec.call("check_forget", { id: secretsId }).catch(() => {}), sleep(SYNC_TIMEOUT_MS, null, { ref: false })])
  }
  whenIdle(ctx, handle)
  changed(ctx, handle.workspaceId)
  return { ...verdict, durationMs: Date.now() - started, confidentiality }
}

function noteQuota(ctx: Ctx, workspaceId: string, outcome: CommandOutcome["outcome"]): void {
  const notices = ctx.runtime.checkQuotaNotices
  if (outcome === "ok" || outcome === "anomaly" || outcome === "check_error") notices.delete(workspaceId)
  if (outcome !== "skipped_quota") return
  const last = notices.get(workspaceId)
  if (last !== undefined && Date.now() - last < QUOTA_NOTICE_MS) return
  notices.set(workspaceId, Date.now())
  emit(ctx, "quota_exceeded", { workspaceId })
}

export async function runCommandCheck(ctx: Ctx, schedule: ScheduleRow, options: CommandCheckOptions): Promise<CommandOutcome> {
  const started = Date.now()
  let result: CommandOutcome
  try {
    const attached = await acquire(ctx, schedule.workspace_id, options.manual, options.signal, async (handle, w) => {
      const run: Run = { scheduleId: schedule.id, abort: new AbortController(), reason: null }
      handle.running.add(run)
      if (handle.idleTimer) clearTimeout(handle.idleTimer)
      changed(ctx, w.id)
      const detach = () => {
        handle.running.delete(run)
        whenIdle(ctx, handle)
        changed(ctx, w.id)
      }
      const secretsId = await pushSecrets(ctx, w, handle, schedule, options).catch((error: unknown) => {
        detach()
        throw error
      })
      if (handle.state === "running") return { handle, run, secretsId }
      detach()
      return null
    })
    result = await execute(ctx, schedule, options, attached.handle, attached.run, attached.secretsId)
  } catch (error) {
    if (!(error instanceof Refused)) throw error
    result = {
      outcome: error.outcome,
      exitCode: null,
      signal: null,
      error: error.message || null,
      output: "",
      durationMs: Date.now() - started,
      confidentiality: "PUBLIC",
    }
  }
  if (!options.manual) noteQuota(ctx, schedule.workspace_id, result.outcome)
  return result
}

export function forgetCheckSchedule(ctx: Ctx, workspaceId: string, scheduleId: string): void {
  const handle = ctx.runtime.checkVms.get(workspaceId)
  if (handle?.pushedSchedules.has(scheduleId)) void drain(ctx, handle)
}

function pushedSecretsReleased(ctx: Ctx, scheduleId: string, pushed: { credentialIds: string[] }): boolean {
  const row = ctx.db.get<ScheduleRow>("SELECT * FROM schedules WHERE id = ?", scheduleId)
  if (!row?.enabled || row.check_kind !== "command") return true
  const current = json<string[]>(row.check_credential_ids)
  return pushed.credentialIds.some((id) => !current.includes(id))
}

export function reconcileCheckVms(ctx: Ctx): void {
  for (const handle of [...ctx.runtime.checkVms.values()]) {
    const w = getWorkspace(ctx, handle.workspaceId)
    if (!w) destroy(ctx, handle, "workspace_deleted")
    else if (ownerProblem(ctx, w)) destroy(ctx, handle, "schedule_unauthorized")
    else if ([...handle.mountedCredentialIds].some((id) => !usable(ctx, w, "credential", id))) destroy(ctx, handle, "credential_revoked")
    else if (handle.state === "running" && [...handle.pushedSchedules].some(([id, pushed]) => pushedSecretsReleased(ctx, id, pushed))) void drain(ctx, handle)
  }
}

export async function stopCheckVm(ctx: Ctx, actor: UserRow | "operator", workspaceId: string): Promise<boolean> {
  const w = sandboxWorkspace(ctx, actor, workspaceId)
  const handle = ctx.runtime.checkVms.get(w.id)
  if (handle) await drain(ctx, handle, true)
  return !!handle
}

export async function restartCheckVm(ctx: Ctx, actor: UserRow | "operator", workspaceId: string): Promise<boolean> {
  const w = sandboxWorkspace(ctx, actor, workspaceId)
  if (ctx.runtime.clearingCache.has(w.id)) throw clearingError()
  const handle = ctx.runtime.checkVms.get(w.id)
  if (handle) await drain(ctx, handle, true)
  await acquire(ctx, w.id, true, undefined, () => true)
  return !!handle
}

export function checkSandboxViews(ctx: Ctx, viewer: UserRow | "operator"): CheckSandbox[] {
  const all = viewer === "operator" || isSysAdmin(viewer)
  return [...ctx.runtime.checkVms.values()].flatMap((handle): CheckSandbox[] => {
    const w = getWorkspace(ctx, handle.workspaceId)
    if (handle.state === "destroyed" || !w || !(all || isMember(ctx, viewer.id, w))) return []
    return [
      {
        workspaceId: handle.workspaceId,
        status: handle.state,
        since: new Date(handle.since).toISOString(),
        lastUsedAt: new Date(handle.lastUsedAt).toISOString(),
        runningChecks: handle.running.size,
        scheduleIds: [...new Set([...handle.running].map((run) => run.scheduleId))],
      },
    ]
  })
}

export async function whileClearingCache<T>(ctx: Ctx, workspaceId: string, task: () => Promise<T>): Promise<T> {
  const { drained } = await checkLock(ctx, workspaceId, () => {
    if (ctx.runtime.clearingCache.has(workspaceId)) throw conflict("The cache of this workspace is already being cleared.")
    const handle = ctx.runtime.checkVms.get(workspaceId)
    if (handle?.running.size) throw conflict("A check is running in this workspace. Wait for it to finish, then clear the cache.")
    if (handle && handle.state !== "running") throw conflict("The check sandbox of this workspace is starting or stopping. Try again in a moment.")
    ctx.runtime.clearingCache.add(workspaceId)
    return { drained: handle ? drain(ctx, handle) : Promise.resolve() }
  })
  try {
    await drained
    return await task()
  } finally {
    ctx.runtime.clearingCache.delete(workspaceId)
    ctx.runtime.slotFreed()
  }
}

export async function shutdownChecks(ctx: Ctx): Promise<void> {
  await Promise.all([...ctx.runtime.checkVms.values()].map((handle) => drain(ctx, handle, true)))
}
