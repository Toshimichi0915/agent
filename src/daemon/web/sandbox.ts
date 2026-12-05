import { setTimeout as sleep } from "node:timers/promises"

import type { ExecEvent, GuestSite, SiteStatus } from "../../shared/exec.ts"
import type { EventType, SiteLogLine, SiteLogs, WebSandbox } from "../../shared/model.ts"
import { MAX_LOG_LINES } from "../../shared/web.ts"
import { webErrorText } from "../../shared/wording.ts"
import type { Ctx } from "../context.ts"
import { activeGroupAdminIds, getUser, getWorkspace, isMember, isSysAdmin, usable } from "../core/acl.ts"
import { admitWorkspaceVm } from "../core/disk.ts"
import { egressFor } from "../core/egress.ts"
import { emit } from "../core/notify.ts"
import { credentialEnv } from "../core/resources.ts"
import { markWorkspaceMutated } from "../core/sessions.ts"
import { sha256hex } from "../crypto.ts"
import { json } from "../db/index.ts"
import type { CredentialRow, UserRow, WebSiteRow, WorkspaceRow } from "../db/rows.ts"
import { createScrubber, envSecrets } from "../engine/scrub.ts"
import { ApiError, conflict } from "../errors.ts"
import type { Scrubber, Stream } from "../runtime.ts"
import { ShellMux } from "../ssh/mux.ts"
import type { Vm } from "../vm/vm.ts"

export const MAX_STREAMS = 512
const LOG_BYTES = 256 * 1024
const PARTIAL_LINE_BYTES = 8 * 1024
const PUSH_TIMEOUT_MS = 30_000
const SHUTDOWN_TIMEOUT_MS = 8000
const CRASH_WINDOW_MS = 10 * 60_000
const CRASH_STABLE_MS = 5 * 60_000
const MAX_CRASHES = 5

export type SiteLog = { workspaceId: string; lines: SiteLogLine[]; bytes: number; next: number; partial: { out: string; err: string }; privateEnv: boolean }
export type WebTicket = { sessionHash: string; userId: string; siteId: string; returnTo: string; expires: number }
export type WebStream = {
  workspaceId: string
  siteId: string
  userId: string | null
  sessionHash: string | null
  ip: string
  port: number
  subdomain: string
  visibility: string
  close(): void
}

type Handle = { abort: AbortController; cancelled: boolean; vm: Vm | null; mux: ShellMux | null; slot: boolean; settled: Promise<void>; settle(): void }

export type WebVm = {
  workspaceId: string
  status: "starting" | "running" | "stopped"
  error: string | null
  since: number
  handle: Handle | null
  sites: Map<string, SiteStatus>
  scrubber: Scrubber
  pushed: string | null
  privateEnv: boolean
  envCredentials: boolean
  crashes: number[]
  retry: NodeJS.Timeout | null
}

export function webLock<T>(ctx: Ctx, workspaceId: string, task: () => Promise<T> | T): Promise<T> {
  const previous = ctx.runtime.webLocks.get(workspaceId) ?? Promise.resolve()
  const next = previous.then(task)
  const tail = next.catch(() => {})
  ctx.runtime.webLocks.set(workspaceId, tail)
  void tail.then(() => ctx.runtime.webLocks.get(workspaceId) === tail && ctx.runtime.webLocks.delete(workspaceId))
  return next
}

function stateOf(ctx: Ctx, workspaceId: string): WebVm {
  let state = ctx.runtime.webVms.get(workspaceId)
  if (!state) {
    state = {
      workspaceId,
      status: "stopped",
      error: null,
      since: Date.now(),
      handle: null,
      sites: new Map(),
      scrubber: createScrubber(),
      pushed: null,
      privateEnv: false,
      envCredentials: false,
      crashes: [],
      retry: null,
    }
    ctx.runtime.webVms.set(workspaceId, state)
  }
  return state
}

export const webVmOf = (ctx: Ctx, workspaceId: string): WebVm | undefined => ctx.runtime.webVms.get(workspaceId)
const isCurrent = (ctx: Ctx, workspaceId: string, handle: Handle) => !handle.cancelled && ctx.runtime.webVms.get(workspaceId)?.handle === handle

function changed(ctx: Ctx, workspaceId: string): void {
  const w = ctx.db.get<WorkspaceRow>("SELECT * FROM workspaces WHERE id = ?", workspaceId)
  ctx.runtime.broadcast("changed", {}, (stream: Stream) => {
    const user = getUser(ctx, stream.userId)
    return !!user && (isSysAdmin(user) || (!!w && isMember(ctx, user.id, w)))
  })
}

export function ownerProblem(ctx: Ctx, w: WorkspaceRow): "user_disabled" | "no_active_admin" | null {
  if (w.owner_kind === "user") return getUser(ctx, w.owner_id)?.disabled === 0 ? null : "user_disabled"
  return activeGroupAdminIds(ctx, w.owner_id).length ? null : "no_active_admin"
}

export const enabledSites = (ctx: Ctx, workspaceId: string) =>
  ctx.db.all<WebSiteRow>("SELECT * FROM workspace_web_sites WHERE workspace_id = ? AND enabled = 1 ORDER BY created, id", workspaceId)

export async function admitWeb(ctx: Ctx, w: WorkspaceRow): Promise<Handle> {
  if (!ctx.config.web.base_domain) throw new ApiError(409, "hosting_off", webErrorText("hosting_off"))
  const owner = ownerProblem(ctx, w)
  if (owner) throw new ApiError(409, owner, webErrorText(owner))
  await admitWorkspaceVm(ctx, w)
  if (ctx.runtime.webSlots >= ctx.config.vm.max_web) throw new ApiError(409, "pool_full", webErrorText("pool_full"))
  ctx.runtime.webSlots++
  let settle!: () => void
  const settled = new Promise<void>((resolve) => (settle = resolve))
  return { abort: new AbortController(), cancelled: false, vm: null, mux: null, slot: true, settled, settle }
}

export function destroyHandle(ctx: Ctx, handle: Handle): void {
  if (handle.cancelled) return
  handle.cancelled = true
  handle.abort.abort()
  handle.mux?.shutdown()
  handle.vm?.destroy()
  if (handle.slot) {
    handle.slot = false
    ctx.runtime.webSlots--
  }
  handle.settle()
}

export function launchWeb(ctx: Ctx, workspaceId: string, handle: Handle): void {
  const state = stateOf(ctx, workspaceId)
  if (state.handle && state.handle !== handle) destroyHandle(ctx, state.handle)
  if (state.retry) clearTimeout(state.retry)
  Object.assign(state, { handle, status: "starting", error: null, since: Date.now(), pushed: null, retry: null })
  state.sites.clear()
  changed(ctx, workspaceId)
  void boot(ctx, workspaceId, handle)
}

async function boot(ctx: Ctx, workspaceId: string, handle: Handle): Promise<void> {
  const state = stateOf(ctx, workspaceId)
  try {
    const w = getWorkspace(ctx, workspaceId)
    if (!w) throw new Error("the workspace was deleted")
    const vm = await ctx.bootVm({ kind: "web", share: w.fs_path, egress: egressFor(ctx, { allow: "web", workspaceId }), signal: handle.abort.signal })
    if (handle.cancelled) return vm.destroy()
    handle.vm = vm
    handle.mux = new ShellMux(
      vm.web!,
      (reason) => {
        console.error(`hortusd: the web sandbox of workspace ${workspaceId} broke the channel protocol (${reason}); stopping it`)
        if (isCurrent(ctx, workspaceId, handle)) void stopWebVm(ctx, workspaceId, "mux_protocol_violation", { notify: "web_vm_stopped" })
      },
      MAX_STREAMS,
    )
    vm.exec.onEvent = (event) => guestEvent(ctx, workspaceId, handle, event)
    void vm.exited.then(() => vmExited(ctx, workspaceId, handle))
    markWorkspaceMutated(ctx, workspaceId)
    await webLock(ctx, workspaceId, async () => {
      if (!isCurrent(ctx, workspaceId, handle)) return
      const live = getWorkspace(ctx, workspaceId)
      const owner = live && ownerProblem(ctx, live)
      if (!live || owner || !enabledSites(ctx, workspaceId).length) return void stopWebVm(ctx, workspaceId, owner || null)
      await push(ctx, workspaceId, handle)
      if (!isCurrent(ctx, workspaceId, handle)) return
      state.status = "running"
      state.since = Date.now()
      changed(ctx, workspaceId)
    })
  } catch (error) {
    if (!isCurrent(ctx, workspaceId, handle)) return
    console.error(`hortusd: the web sandbox of workspace ${workspaceId} could not start: ${(error as Error).message}`)
    await stopWebVm(ctx, workspaceId, "boot_failed", { notify: "web_vm_stopped" })
  } finally {
    handle.settle()
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([promise, sleep(ms, null, { ref: false }).then(() => Promise.reject(new Error(`${what} timed out`)))])
}

type Desired = { sites: GuestSite[]; signature: string; secrets: [string, string[]][]; privateEnv: boolean; envCredentials: boolean }

function attachedCredentials(ctx: Ctx, w: WorkspaceRow, site: WebSiteRow): CredentialRow[] {
  return json<string[]>(site.credential_ids)
    .filter((id) => usable(ctx, w, "credential", id))
    .flatMap((id) => ctx.db.get<CredentialRow>("SELECT * FROM credentials WHERE id = ? AND kind = 'env'", id) ?? [])
}

export function configSignature(ctx: Ctx, workspaceId: string): string {
  const rows = enabledSites(ctx, workspaceId)
  const updated = (ids: string[]) => ids.map((id) => ctx.db.get<{ updated: string }>("SELECT updated FROM credentials WHERE id = ?", id)?.updated ?? "")
  return sha256hex(JSON.stringify(rows.map((row) => [row.id, row.port, row.command, row.cwd, row.credential_ids, updated(json(row.credential_ids))])))
}

function desired(ctx: Ctx, w: WorkspaceRow): Desired {
  const secrets: [string, string[]][] = []
  let privateEnv = false
  let envCredentials = false
  const sites = enabledSites(ctx, w.id).map((row): GuestSite => {
    const env: Record<string, string> = {}
    for (const credential of attachedCredentials(ctx, w, row)) {
      const entries = credentialEnv(ctx, credential)
      for (const entry of entries) env[entry.key] = entry.value
      secrets.push([credential.name, envSecrets(entries)])
      envCredentials = true
      if (credential.confidentiality === "PRIVATE") privateEnv = true
    }
    return { id: row.id, port: row.port, command: row.command, cwd: row.cwd, env }
  })
  return { sites, signature: configSignature(ctx, w.id), secrets, privateEnv, envCredentials }
}

async function push(ctx: Ctx, workspaceId: string, handle: Handle): Promise<void> {
  const w = getWorkspace(ctx, workspaceId)
  if (!w || !handle.vm) return
  const state = stateOf(ctx, workspaceId)
  const want = desired(ctx, w)
  for (const [label, values] of want.secrets) state.scrubber.add(label, values)
  state.privateEnv ||= want.privateEnv
  state.envCredentials = want.envCredentials
  const result = await withTimeout(handle.vm.exec.call("web_sites", { sites: want.sites }), PUSH_TIMEOUT_MS, "sending the app settings")
  if (!isCurrent(ctx, workspaceId, handle)) return
  state.pushed = want.signature
  state.sites = new Map(Object.entries(result.sites))
  changed(ctx, workspaceId)
}

function guestEvent(ctx: Ctx, workspaceId: string, handle: Handle, event: ExecEvent): void {
  if (!isCurrent(ctx, workspaceId, handle)) return
  const state = stateOf(ctx, workspaceId)
  if (event.event === "log") return appendLog(ctx, workspaceId, event.id, event.stream, event.text)
  const before = state.sites.get(event.id)
  state.sites.set(event.id, { state: event.state, exitCode: event.exitCode, signal: event.signal })
  if (event.state === "crash_loop" && before?.state !== "crash_loop") emit(ctx, "web_site_crashed", { workspaceId })
  changed(ctx, workspaceId)
}

export function appendLog(ctx: Ctx, workspaceId: string, siteId: string, stream: "out" | "err", text: string): void {
  if (!ctx.db.get("SELECT 1 FROM workspace_web_sites WHERE id = ? AND workspace_id = ?", siteId, workspaceId)) return
  let log = ctx.runtime.siteLogs.get(siteId)
  if (!log) ctx.runtime.siteLogs.set(siteId, (log = { workspaceId, lines: [], bytes: 0, next: 1, partial: { out: "", err: "" }, privateEnv: false }))
  const state = stateOf(ctx, workspaceId)
  if (state.privateEnv) log.privateEnv = true
  const pieces = (log.partial[stream] + text).split("\n")
  log.partial[stream] = pieces.pop()!
  if (log.partial[stream].length > PARTIAL_LINE_BYTES + state.scrubber.longest()) {
    const scrubbed = state.scrubber.scrub(log.partial[stream])
    const cut = Math.max(0, scrubbed.length - state.scrubber.longest())
    pieces.push(scrubbed.slice(0, cut))
    log.partial[stream] = scrubbed.slice(cut)
  }
  const at = new Date().toISOString()
  for (const piece of pieces) {
    const line = state.scrubber.scrub(piece.replace(/\r$/, ""))
    log.lines.push({ seq: log.next++, at, stream, text: line })
    log.bytes += Buffer.byteLength(line)
  }
  while (log.lines.length > MAX_LOG_LINES || log.bytes > LOG_BYTES) log.bytes -= Buffer.byteLength(log.lines.shift()!.text)
}

export function readLog(ctx: Ctx, siteId: string, after = 0): SiteLogs {
  const log = ctx.runtime.siteLogs.get(siteId)
  if (!log) return { lines: [], next: 1 }
  return { lines: log.lines.filter((line) => line.seq > after), next: log.next }
}

export function forgetLogs(ctx: Ctx, match: (siteId: string, log: SiteLog) => boolean): void {
  for (const [siteId, log] of [...ctx.runtime.siteLogs]) if (match(siteId, log)) ctx.runtime.siteLogs.delete(siteId)
}

function vmExited(ctx: Ctx, workspaceId: string, handle: Handle): void {
  if (!isCurrent(ctx, workspaceId, handle)) return
  const state = stateOf(ctx, workspaceId)
  const uptime = Date.now() - state.since
  console.error(`hortusd: the web sandbox of workspace ${workspaceId} stopped unexpectedly\n${handle.vm?.console ?? ""}`)
  if (uptime >= CRASH_STABLE_MS) state.crashes = []
  const now = Date.now()
  state.crashes = [...state.crashes.filter((at) => now - at < CRASH_WINDOW_MS), now]
  if (state.crashes.length >= MAX_CRASHES) return void stopWebVm(ctx, workspaceId, "vm_crash_loop", { notify: "web_vm_stopped" })
  void stopWebVm(ctx, workspaceId, null).then(() => {
    const restart = stateOf(ctx, workspaceId)
    restart.status = "starting"
    restart.retry = setTimeout(() => void relaunch(ctx, workspaceId), Math.min(30_000, 2000 * 2 ** (state.crashes.length - 1)))
    restart.retry.unref()
    changed(ctx, workspaceId)
  })
}

export function relaunch(ctx: Ctx, workspaceId: string): Promise<void> {
  return webLock(ctx, workspaceId, async () => {
    const w = getWorkspace(ctx, workspaceId)
    if (!w) return
    const state = stateOf(ctx, workspaceId)
    state.retry = null
    if (state.handle || !enabledSites(ctx, workspaceId).length) {
      if (!state.handle && state.status === "starting") Object.assign(state, { status: "stopped", since: Date.now() })
      return
    }
    try {
      launchWeb(ctx, workspaceId, await admitWeb(ctx, w))
    } catch (error) {
      const code = error instanceof ApiError ? error.code : "boot_failed"
      Object.assign(state, { status: "stopped", error: code, since: Date.now() })
      changed(ctx, workspaceId)
      emit(ctx, code === "quota_exceeded" ? "quota_exceeded" : "web_vm_stopped", { workspaceId })
    }
  })
}

export type StopOptions = { graceful?: boolean; notify?: EventType }

export async function stopWebVm(ctx: Ctx, workspaceId: string, error: string | null, options: StopOptions = {}): Promise<void> {
  const state = ctx.runtime.webVms.get(workspaceId)
  if (!state) return
  if (state.retry) clearTimeout(state.retry)
  state.retry = null
  const handle = state.handle
  Object.assign(state, { handle: null, status: "stopped", error, since: Date.now(), pushed: null })
  state.sites.clear()
  closeWebStreams(ctx, (stream) => stream.workspaceId === workspaceId)
  if (options.notify) emit(ctx, options.notify, { workspaceId })
  changed(ctx, workspaceId)
  if (!handle) return
  if (options.graceful && handle.vm && !handle.cancelled) {
    await withTimeout(handle.vm.exec.call("web_shutdown", {}), SHUTDOWN_TIMEOUT_MS, "stopping the apps").catch(() => {})
  }
  destroyHandle(ctx, handle)
  markWorkspaceMutated(ctx, workspaceId)
}

export function closeWebStreams(ctx: Ctx, match: (stream: WebStream) => boolean): void {
  for (const stream of [...ctx.runtime.webStreams]) {
    if (!match(stream)) continue
    ctx.runtime.webStreams.delete(stream)
    stream.close()
  }
}

export function reconcileWeb(ctx: Ctx): void {
  for (const [workspaceId, state] of ctx.runtime.webVms) {
    if (!state.handle) continue
    const w = getWorkspace(ctx, workspaceId)
    const owner = w && ownerProblem(ctx, w)
    if (!w || owner) {
      void stopWebVm(ctx, workspaceId, owner || null)
      continue
    }
    if (!enabledSites(ctx, workspaceId).length) {
      void webLock(ctx, workspaceId, async () => {
        if (state.handle && !enabledSites(ctx, workspaceId).length) await stopWebVm(ctx, workspaceId, null, { graceful: true })
      })
      continue
    }
    if (state.status === "running" && state.pushed !== configSignature(ctx, workspaceId)) void webLock(ctx, workspaceId, () => repush(ctx, workspaceId))
  }
}

async function repush(ctx: Ctx, workspaceId: string): Promise<void> {
  const state = stateOf(ctx, workspaceId)
  const handle = state.handle
  if (!handle || state.status !== "running" || state.pushed === configSignature(ctx, workspaceId)) return
  try {
    await push(ctx, workspaceId, handle)
  } catch (error) {
    if (!isCurrent(ctx, workspaceId, handle)) return
    console.error(`hortusd: could not update the apps in the web sandbox of workspace ${workspaceId} (${(error as Error).message}); restarting it`)
    await stopWebVm(ctx, workspaceId, null)
    void relaunch(ctx, workspaceId)
  }
}

export async function startOrPush(ctx: Ctx, w: WorkspaceRow, commit: () => void): Promise<void> {
  await webLock(ctx, w.id, async () => {
    const state = ctx.runtime.webVms.get(w.id)
    const handle = state?.handle ? null : await admitWeb(ctx, w)
    try {
      commit()
    } catch (error) {
      if (handle) destroyHandle(ctx, handle)
      throw error
    }
    if (handle) launchWeb(ctx, w.id, handle)
    else await repush(ctx, w.id)
  })
}

export async function restartSiteProcess(ctx: Ctx, workspaceId: string, siteId: string, signal?: AbortSignal): Promise<SiteStatus> {
  let state = stateOf(ctx, workspaceId)
  if (state.status === "starting" && state.handle) {
    await Promise.race([state.handle.settled, new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true }))])
    if (signal?.aborted) throw new Error("Stopped.")
    state = stateOf(ctx, workspaceId)
  }
  const handle = state.handle
  if (state.status !== "running" || !handle?.vm) {
    const startable = !state.error || state.error === "stopped_manually" || state.error === "stopped_by_system_admin"
    throw conflict(
      ["The web sandbox is not running.", state.error && webErrorText(state.error), startable && "A Workspace Admin can start it."].filter(Boolean).join(" "),
    )
  }
  if (!state.sites.has(siteId)) throw conflict("That app is not running yet. Wait a moment and try again.")
  const status = await handle.vm.exec.call("web_restart", { id: siteId, waitMs: 10_000 }, signal)
  markWorkspaceMutated(ctx, workspaceId)
  if (isCurrent(ctx, workspaceId, handle)) {
    state.sites.set(siteId, status)
    changed(ctx, workspaceId)
  }
  return status
}

export function webSandboxViews(ctx: Ctx, viewer: UserRow): WebSandbox[] {
  return [...ctx.runtime.webVms.values()].flatMap((state) => {
    const w = getWorkspace(ctx, state.workspaceId)
    if (!w || (!isSysAdmin(viewer) && !isMember(ctx, viewer.id, w))) return []
    if (state.status === "stopped" && !state.error) return []
    const apps = enabledSites(ctx, w.id).map((site) => ({ name: site.name, visibility: site.visibility }))
    return [{ workspaceId: state.workspaceId, status: state.status, error: state.error, since: new Date(state.since).toISOString(), apps }]
  })
}

export async function autoBootWeb(ctx: Ctx): Promise<void> {
  if (!ctx.config.web.base_domain) return
  const order = ctx.db.all<{ workspace_id: string }>(
    "SELECT workspace_id FROM workspace_web_sites WHERE enabled = 1 GROUP BY workspace_id ORDER BY MIN(created), workspace_id",
  )
  for (const { workspace_id } of order) await relaunch(ctx, workspace_id)
}

export async function shutdownWeb(ctx: Ctx): Promise<void> {
  await Promise.all([...ctx.runtime.webVms.keys()].map((workspaceId) => stopWebVm(ctx, workspaceId, null, { graceful: true })))
}
