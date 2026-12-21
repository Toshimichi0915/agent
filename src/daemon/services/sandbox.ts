import { setTimeout as sleep } from "node:timers/promises"

import type { ContainerStatus, ExecEvent, GuestService } from "../../shared/exec.ts"
import type { ContainerService, EventType, ServiceProcess, ServiceSandbox } from "../../shared/model.ts"
import { fullImage, maxServiceMemory } from "../../shared/services.ts"
import { serviceErrorText } from "../../shared/wording.ts"
import type { Ctx } from "../context.ts"
import { getWorkspace, isMember, isSysAdmin, notifyMembers, ownerProblem } from "../core/acl.ts"
import { admitWorkspaceVm } from "../core/disk.ts"
import { emit } from "../core/notify.ts"
import { appendProcessLog } from "../core/process-logs.ts"
import { credentialEnv } from "../core/resources.ts"
import { sha256hex } from "../crypto.ts"
import { json } from "../db/index.ts"
import type { CredentialRow, ServiceRow, ServiceVolumeRow, UserRow, WorkspaceRow } from "../db/rows.ts"
import { createScrubber, withEachLine } from "../engine/scrub.ts"
import { ApiError, conflict } from "../errors.ts"
import { keyedLock, type Scrubber } from "../runtime.ts"
import { ShellMux } from "../ssh/mux.ts"
import { retryAfterCrash } from "../vm/crashes.ts"
import { DISK_DAMAGED, type Vm } from "../vm/vm.ts"
import { attachedCredentials, registryAuth, serviceSecrets, usesPrivateCredential } from "./credentials.ts"
import { deletedVolumeIds, discardIfUnused, diskFormatted, forgetVolumes, prepareDisk } from "./disk.ts"
import { closeServiceStreams, MAX_STREAMS, sandboxEgress } from "./network.ts"

const CREATE_TIMEOUT_MS = 120_000
const SHUTDOWN_MARGIN_MS = 10_000
const DAEMON_STOP_GRACE_S = 15
const MAINTENANCE_MS = 120_000
const PULL_MARGIN_MS = 10_000
const MAX_PULL_ERROR_BYTES = 512
const EXPLAINED_BOOT_ERRORS = new Set([DISK_DAMAGED, "image_missing", "image_outdated"])

type Handle = { abort: AbortController; cancelled: boolean; vm: Vm | null; mux: ShellMux | null; gone: Promise<void>; settled: Promise<void>; settle(): void }
type Container = { signature: string; mounts: { volumeId: string; readOnly: boolean }[]; credentialIds: string[] }
type Update = { abort: AbortController; signature: string; downloads: boolean }

export type ServiceVm = {
  workspaceId: string
  status: ServiceSandbox["status"]
  error: string | null
  since: number
  handle: Handle | null
  containers: Map<string, Container>
  updates: Map<string, Update>
  failed: Map<string, string>
  processes: Map<string, ContainerStatus>
  sizes: Map<string, number>
  scrubber: Scrubber
  privateEnv: boolean
  synced: string | null
  crashes: number[]
  retry: NodeJS.Timeout | null
}

export const serviceLock = <T>(ctx: Ctx, workspaceId: string, task: () => Promise<T> | T): Promise<T> => keyedLock(ctx.runtime.serviceLocks, workspaceId, task)

export const serviceVmOf = (ctx: Ctx, workspaceId: string): ServiceVm | undefined => ctx.runtime.serviceVms.get(workspaceId)

function stateOf(ctx: Ctx, workspaceId: string): ServiceVm {
  let state = ctx.runtime.serviceVms.get(workspaceId)
  if (!state) {
    state = {
      workspaceId,
      status: "stopped",
      error: null,
      since: Date.now(),
      handle: null,
      containers: new Map(),
      updates: new Map(),
      failed: new Map(),
      processes: new Map(),
      sizes: new Map(),
      scrubber: createScrubber(),
      privateEnv: false,
      synced: null,
      crashes: [],
      retry: null,
    }
    ctx.runtime.serviceVms.set(workspaceId, state)
  }
  return state
}

const isCurrent = (state: ServiceVm, handle: Handle) => !handle.cancelled && state.handle === handle

export const enabledServices = (ctx: Ctx, workspaceId: string) =>
  ctx.db.all<ServiceRow>("SELECT * FROM workspace_services WHERE workspace_id = ? AND enabled = 1 ORDER BY created, id", workspaceId)

export const serviceMounts = (ctx: Ctx, serviceId: string) =>
  ctx.db.all<ServiceVolumeRow>("SELECT * FROM workspace_service_volumes WHERE service_id = ? ORDER BY mount_path", serviceId)

function signatures(ctx: Ctx, row: ServiceRow): { container: string; full: string } {
  const values = (ids: string[]) =>
    ids.map((id) => {
      const credential = ctx.db.get<CredentialRow>("SELECT * FROM credentials WHERE id = ?", id)
      return [id, credential ? credentialEnv(ctx, credential) : []]
    })
  const mounts = serviceMounts(ctx, row.id).map((mount) => [mount.volume_id, mount.mount_path, mount.read_only])
  const { name, image, entrypoint, command, ports, env_vars, healthcheck_cmd, memory_mb, stop_grace_s } = row
  const config = [name, image, entrypoint, command, ports, env_vars, healthcheck_cmd, memory_mb, stop_grace_s, values(json(row.credential_ids)), mounts]
  const container = sha256hex(JSON.stringify(config))
  return { container, full: sha256hex(JSON.stringify([container, values(row.registry_credential_id ? [row.registry_credential_id] : [])])) }
}

const workspaceSignature = (ctx: Ctx, workspaceId: string) =>
  JSON.stringify(enabledServices(ctx, workspaceId).map((row) => [row.id, row.revision, signatures(ctx, row).full]))

const failureKey = (row: ServiceRow, signature: string) => `${row.revision} ${signature}`

async function admit(ctx: Ctx, w: WorkspaceRow): Promise<void> {
  if (!ctx.config.services.enabled) throw new ApiError(409, "services_off", serviceErrorText("services_off"))
  const owner = ownerProblem(ctx, w)
  if (owner) throw new ApiError(409, owner, serviceErrorText(owner))
  await admitWorkspaceVm(ctx, w)
}

function requireSlot(ctx: Ctx): void {
  const live = [...ctx.runtime.serviceVms.values()].filter((state) => state.handle).length
  if (live >= ctx.config.vm.max_service) throw new ApiError(409, "pool_full", serviceErrorText("pool_full"))
}

function newHandle(state: ServiceVm, status: ServiceVm["status"]): Handle {
  let settle!: () => void
  const settled = new Promise<void>((resolve) => (settle = resolve))
  const handle: Handle = { abort: new AbortController(), cancelled: false, vm: null, mux: null, gone: Promise.resolve(), settled, settle }
  if (state.retry) clearTimeout(state.retry)
  Object.assign(state, { handle, status, since: Date.now(), retry: null, synced: null })
  return handle
}

async function bootOn(ctx: Ctx, w: WorkspaceRow, handle: Handle, network: boolean): Promise<Vm> {
  const disk = prepareDisk(ctx, w)
  const booting = ctx.bootVm({ kind: "service", disk, egress: network ? sandboxEgress(ctx, "service", w.id) : undefined, signal: handle.abort.signal })
  handle.gone = booting.then(
    (vm) => vm.exited,
    () => {},
  )
  const vm = await booting
  handle.vm = vm
  if (handle.abort.signal.aborted) vm.destroy()
  else if (disk.format) diskFormatted(ctx, w.id)
  return vm
}

function kill(handle: Handle): void {
  handle.cancelled = true
  handle.abort.abort()
  handle.mux?.shutdown()
  handle.vm?.destroy()
}

function launch(ctx: Ctx, workspaceId: string): void {
  const state = stateOf(ctx, workspaceId)
  const handle = newHandle(state, "starting")
  Object.assign(state, { error: null, privateEnv: false })
  notifyMembers(ctx, workspaceId)
  void boot(ctx, state, handle)
}

async function boot(ctx: Ctx, state: ServiceVm, handle: Handle): Promise<void> {
  const { workspaceId } = state
  try {
    const w = getWorkspace(ctx, workspaceId)
    if (!w) throw new Error("the workspace was deleted")
    const vm = await bootOn(ctx, w, handle, true)
    if (handle.cancelled) return
    handle.mux = new ShellMux(
      vm.services!,
      (reason) => {
        console.error(`hortusd: the service sandbox of workspace ${workspaceId} broke the channel protocol (${reason}); stopping it`)
        if (isCurrent(state, handle)) void stopServiceVm(ctx, workspaceId, "mux_protocol_violation", { notify: "service_vm_stopped" })
      },
      MAX_STREAMS,
    )
    vm.exec.onEvent = (event) => guestEvent(ctx, state, handle, event)
    void vm.exited.then(() => vmExited(ctx, state, handle))
    await serviceLock(ctx, workspaceId, async () => {
      if (!isCurrent(state, handle)) return
      const live = getWorkspace(ctx, workspaceId)
      const owner = live && ownerProblem(ctx, live)
      if (!live || owner || !enabledServices(ctx, workspaceId).length) return void stopServiceVm(ctx, workspaceId, owner || null)
      await dropDeletedVolumes(ctx, workspaceId, vm)
      if (!isCurrent(state, handle)) return
      Object.assign(state, { status: "running", since: Date.now() })
      notifyMembers(ctx, workspaceId)
      await sync(ctx, state)
    })
  } catch (error) {
    if (!isCurrent(state, handle)) return
    console.error(`hortusd: the service sandbox of workspace ${workspaceId} could not start: ${(error as Error).message}`)
    const code = error instanceof ApiError && EXPLAINED_BOOT_ERRORS.has(error.code) ? error.code : "boot_failed"
    await stopServiceVm(ctx, workspaceId, code, { notify: "service_vm_stopped" })
  } finally {
    handle.settle()
  }
}

export async function dropDeletedVolumes(ctx: Ctx, workspaceId: string, vm: Vm): Promise<void> {
  const ids = deletedVolumeIds(ctx, workspaceId)
  if (!ids.length) return
  try {
    await vm.exec.call("volumes_delete", { ids }, AbortSignal.timeout(MAINTENANCE_MS))
    forgetVolumes(ctx, ids)
  } catch (error) {
    console.error(`hortusd: the data of deleted volumes ${ids.join(", ")} in workspace ${workspaceId} could not be erased yet: ${(error as Error).message}`)
  }
}

async function sync(ctx: Ctx, state: ServiceVm): Promise<void> {
  const { workspaceId, handle } = state
  if (!handle?.vm || state.status !== "running" || handle.cancelled) return
  const rows = new Map(enabledServices(ctx, workspaceId).map((row) => [row.id, row]))
  state.synced = workspaceSignature(ctx, workspaceId)
  const w = getWorkspace(ctx, workspaceId)
  if (!w) return
  for (const row of rows.values()) hideSecrets(ctx, state, w, row)
  for (const id of new Set([...state.containers.keys(), ...state.updates.keys()])) {
    const row = rows.get(id)
    const container = state.containers.get(id)
    if (row && !(container && takenAway(ctx, row, container))) continue
    cancelUpdate(state, id)
    if (container) await stopContainer(state, handle, id)
    if (!isCurrent(state, handle)) return
  }
  for (const row of rows.values()) {
    const { container, full } = signatures(ctx, row)
    const update = state.updates.get(row.id)
    if (update ? update.signature === full : state.containers.get(row.id)?.signature === container || state.failed.get(row.id) === failureKey(row, full))
      continue
    startUpdate(ctx, state, handle, row, false)
  }
  notifyMembers(ctx, workspaceId)
}

function takenAway(ctx: Ctx, row: ServiceRow, container: Container): boolean {
  const mounts = serviceMounts(ctx, row.id)
  const credentials = json<string[]>(row.credential_ids)
  return (
    container.mounts.some((old) => !mounts.some((mount) => mount.volume_id === old.volumeId && (old.readOnly || !mount.read_only))) ||
    container.credentialIds.some((id) => !credentials.includes(id))
  )
}

function cancelUpdate(state: ServiceVm, serviceId: string): void {
  state.updates.get(serviceId)?.abort.abort()
  state.updates.delete(serviceId)
}

async function stopContainer(state: ServiceVm, handle: Handle, serviceId: string): Promise<void> {
  await handle.vm!.exec.call("service_stop", { id: serviceId }, AbortSignal.timeout(CREATE_TIMEOUT_MS + 60_000))
  state.containers.delete(serviceId)
  state.processes.delete(serviceId)
}

function startUpdate(ctx: Ctx, state: ServiceVm, handle: Handle, row: ServiceRow, latest: boolean): void {
  cancelUpdate(state, row.id)
  state.failed.delete(row.id)
  const update: Update = { abort: new AbortController(), signature: signatures(ctx, row).full, downloads: latest || !row.resolved_digest }
  state.updates.set(row.id, update)
  void runUpdate(ctx, state, handle, row, update, latest).finally(() => {
    if (state.updates.get(row.id) !== update) return
    state.updates.delete(row.id)
    notifyMembers(ctx, state.workspaceId)
  })
}

const pullName = (image: string) => fullImage(image).replace(/:[^:/@]+@/, "@")

async function runUpdate(ctx: Ctx, state: ServiceVm, handle: Handle, row: ServiceRow, update: Update, latest: boolean): Promise<void> {
  const { workspaceId } = state
  const alive = () => isCurrent(state, handle) && !handle.vm!.exec.isClosed()
  const current = () => alive() && state.updates.get(row.id) === update
  const w = getWorkspace(ctx, workspaceId)
  if (!w) return
  let image: { digest: string; image: string }
  try {
    const timeoutMs = ctx.config.services.pull_timeout_s * 1000
    const auth = registryAuth(ctx, w, row)
    image = await handle.vm!.exec.call(
      "service_pull",
      { id: row.id, image: pullName(row.image), digest: row.resolved_digest, always: latest, cached: !auth, auth, timeoutMs },
      AbortSignal.any([update.abort.signal, AbortSignal.timeout(timeoutMs + PULL_MARGIN_MS)]),
    )
  } catch (error) {
    if (!current()) return
    const detail = Buffer.from(state.scrubber.scrub((error as Error).message))
      .subarray(-MAX_PULL_ERROR_BYTES)
      .toString("utf8")
    log(ctx, state, row.id, "err", `hortus: ${row.image} could not be downloaded: ${detail}\n`)
    const live = ctx.db.get<ServiceRow>("SELECT * FROM workspace_services WHERE id = ? AND enabled = 1", row.id)
    if (!live || signatures(ctx, live).full !== update.signature) return
    state.failed.set(row.id, failureKey(live, update.signature))
    ctx.db.tx(() => {
      ctx.db.run("UPDATE workspace_services SET last_error = 'image_pull_failed' WHERE id = ?", row.id)
      emit(ctx, "service_update_failed", { workspaceId, service: live.name, serviceError: "image_pull_failed" })
    })
    return
  }
  await serviceLock(ctx, workspaceId, async () => {
    const live = current() ? getWorkspace(ctx, workspaceId) : undefined
    const fresh = live && ctx.db.get<ServiceRow>("SELECT * FROM workspace_services WHERE id = ? AND enabled = 1", row.id)
    if (!live || !fresh || signatures(ctx, fresh).full !== update.signature) return
    const guest = guestService(ctx, live, fresh, image.image)
    state.containers.set(row.id, {
      signature: signatures(ctx, fresh).container,
      mounts: guest.mounts,
      credentialIds: json(fresh.credential_ids),
    })
    const limit = AbortSignal.timeout(CREATE_TIMEOUT_MS + fresh.stop_grace_s * 1000)
    try {
      await handle.vm!.exec.call("service_run", guest, limit)
    } catch (error) {
      if (!alive()) return
      log(ctx, state, row.id, "err", `hortus: the service could not start: ${limit.aborted ? "it took too long" : (error as Error).message}\n`)
      setProcess(ctx, state, row.id, { state: "crash_loop", exitCode: null })
    }
    if (!alive()) return
    ctx.db.tx(() =>
      ctx.db.run("UPDATE workspace_services SET resolved_digest = ?, last_error = NULL WHERE id = ? AND revision = ?", image.digest, row.id, fresh.revision),
    )
  })
}

function hideSecrets(ctx: Ctx, state: ServiceVm, w: WorkspaceRow, row: ServiceRow): void {
  for (const credential of attachedCredentials(ctx, w, row)) {
    state.scrubber.add(credential.name, withEachLine(serviceSecrets(credential)))
    if (credential.confidentiality === "PRIVATE") state.privateEnv = true
  }
}

function guestService(ctx: Ctx, w: WorkspaceRow, row: ServiceRow, image: string): GuestService {
  const env = { ...json<Record<string, string>>(row.env_vars) }
  const ids = json<string[]>(row.credential_ids)
  for (const credential of attachedCredentials(ctx, w, row).filter((c) => ids.includes(c.id))) {
    for (const entry of credential.env) env[entry.key] = entry.value
  }
  const most = maxServiceMemory(ctx.config.vm.service_mem_mb)
  return {
    id: row.id,
    name: row.name,
    image,
    ports: json(row.ports),
    entrypoint: row.entrypoint ? json(row.entrypoint) : null,
    command: row.command ? json(row.command) : null,
    env,
    mounts: serviceMounts(ctx, row.id).map((mount) => ({ volumeId: mount.volume_id, path: mount.mount_path, readOnly: !!mount.read_only })),
    healthcheck: row.healthcheck_cmd,
    memoryMb: Math.min(row.memory_mb ?? most, most),
    graceS: row.stop_grace_s,
  }
}

function log(ctx: Ctx, state: ServiceVm, serviceId: string, stream: "out" | "err", text: string): void {
  if (!ctx.db.get("SELECT 1 FROM workspace_services WHERE id = ? AND workspace_id = ?", serviceId, state.workspaceId)) return
  appendProcessLog(ctx.runtime.serviceLogs, serviceId, state, stream, text)
}

function setProcess(ctx: Ctx, state: ServiceVm, serviceId: string, status: ContainerStatus): void {
  const before = state.processes.get(serviceId)
  const service = ctx.db.get<{ name: string }>("SELECT name FROM workspace_services WHERE id = ? AND enabled = 1", serviceId)?.name
  if (!service) return
  state.processes.set(serviceId, status)
  if (status.state === "crash_loop" && before?.state !== "crash_loop")
    emit(ctx, "service_crashed", { workspaceId: state.workspaceId, service, serviceError: "crash_loop" })
  notifyMembers(ctx, state.workspaceId)
}

function guestEvent(ctx: Ctx, state: ServiceVm, handle: Handle, event: ExecEvent): void {
  if (state.handle !== handle) return
  if (event.event === "log") return log(ctx, state, event.id, event.stream, event.text)
  if (handle.cancelled) return
  if (event.event === "service") setProcess(ctx, state, event.id, { state: event.state, exitCode: event.exitCode })
  if (event.event === "volumes") {
    const sizes = new Map(Object.entries(event.sizes))
    if ([...sizes].every(([id, bytes]) => state.sizes.get(id) === bytes) && sizes.size === state.sizes.size) return
    state.sizes = sizes
    notifyMembers(ctx, state.workspaceId)
  }
}

function vmExited(ctx: Ctx, state: ServiceVm, handle: Handle): void {
  if (!isCurrent(state, handle)) return
  const { workspaceId } = state
  console.error(`hortusd: the service sandbox of workspace ${workspaceId} stopped unexpectedly\n${handle.vm?.console ?? ""}`)
  const delay = retryAfterCrash(state)
  if (delay === null) return void stopServiceVm(ctx, workspaceId, "vm_crash_loop", { notify: "service_vm_stopped" })
  void stopServiceVm(ctx, workspaceId, null).then(() => {
    if (state.handle || state.status !== "stopped" || state.error) return
    state.status = "starting"
    state.retry = setTimeout(() => void relaunch(ctx, workspaceId), delay)
    state.retry.unref()
    notifyMembers(ctx, workspaceId)
  })
}

export async function stopped(state: ServiceVm): Promise<void> {
  const { handle } = state
  if (!handle?.cancelled) return
  await handle.gone
  if (state.handle === handle) state.handle = null
}

export function relaunch(ctx: Ctx, workspaceId: string): Promise<void> {
  return serviceLock(ctx, workspaceId, async () => {
    const w = getWorkspace(ctx, workspaceId)
    if (!w) return
    const state = stateOf(ctx, workspaceId)
    state.retry = null
    await stopped(state)
    if (state.handle || state.error || !enabledServices(ctx, workspaceId).length) {
      if (!state.handle && state.status === "starting") Object.assign(state, { status: "stopped", since: Date.now() })
      return
    }
    try {
      await admit(ctx, w)
      if (state.error) return
      requireSlot(ctx)
      launch(ctx, workspaceId)
    } catch (error) {
      const code = error instanceof ApiError ? error.code : "boot_failed"
      Object.assign(state, { status: "stopped", error: code, since: Date.now() })
      notifyMembers(ctx, workspaceId)
      emit(ctx, code === "quota_exceeded" ? "quota_exceeded" : "service_vm_stopped", { workspaceId, serviceError: code })
    }
  })
}

export type StopOptions = { graceful?: boolean; maxGraceS?: number; notify?: EventType }

export async function stopServiceVm(ctx: Ctx, workspaceId: string, error: string | null, options: StopOptions = {}): Promise<void> {
  const state = ctx.runtime.serviceVms.get(workspaceId)
  if (!state) return
  if (state.retry) clearTimeout(state.retry)
  state.retry = null
  const { handle } = state
  const polite = options.graceful && state.status === "running" && handle?.vm && !handle.cancelled
  if (handle) handle.cancelled = true
  for (const id of [...state.updates.keys()]) cancelUpdate(state, id)
  Object.assign(state, { status: "stopped", error, since: Date.now(), synced: null })
  for (const map of [state.containers, state.processes, state.failed, state.sizes]) map.clear()
  closeServiceStreams(ctx, (stream) => stream.workspaceId === workspaceId)
  if (options.notify) emit(ctx, options.notify, { workspaceId, serviceError: error ?? undefined })
  notifyMembers(ctx, workspaceId)
  if (!handle) return
  if (polite) await shutDown(ctx, workspaceId, handle, options.maxGraceS ?? Infinity)
  kill(handle)
  await stopped(state)
  notifyMembers(ctx, workspaceId)
}

async function shutDown(ctx: Ctx, workspaceId: string, handle: Handle, maxGraceS: number): Promise<void> {
  const longest = ctx.db.get<{ s: number | null }>("SELECT MAX(stop_grace_s) AS s FROM workspace_services WHERE workspace_id = ?", workspaceId)?.s ?? 0
  const graceS = Math.min(maxGraceS, longest)
  const stopped = handle.vm!.exec.call("service_shutdown", { maxGraceS: graceS }).then(
    () => handle.gone,
    () => {},
  )
  await Promise.race([stopped, sleep(graceS * 1000 + SHUTDOWN_MARGIN_MS, null, { ref: false })])
}

export function reconcileServices(ctx: Ctx): void {
  for (const [workspaceId, state] of ctx.runtime.serviceVms) {
    if (usesPrivateCredential(ctx, enabledServices(ctx, workspaceId))) state.privateEnv = true
    for (const row of ctx.db.all<ServiceRow>("SELECT * FROM workspace_services WHERE workspace_id = ?", workspaceId)) {
      const log = ctx.runtime.serviceLogs.get(row.id)
      if (log && (state.privateEnv || usesPrivateCredential(ctx, [row]))) log.privateEnv = true
    }
    if (state.status === "stopped" || state.status === "maintenance" || state.handle?.cancelled) continue
    const w = getWorkspace(ctx, workspaceId)
    const owner = w && ownerProblem(ctx, w)
    if (!w || owner) {
      void stopServiceVm(ctx, workspaceId, owner || null)
      continue
    }
    if (!enabledServices(ctx, workspaceId).length) {
      const stop = async () => {
        if (state.handle && !enabledServices(ctx, workspaceId).length) await stopServiceVm(ctx, workspaceId, null, { graceful: true })
        discardIfUnused(ctx, workspaceId)
      }
      void (state.status === "starting"
        ? stopServiceVm(ctx, workspaceId, null).then(() => serviceLock(ctx, workspaceId, stop))
        : serviceLock(ctx, workspaceId, stop))
      continue
    }
    if (state.status === "running" && state.synced !== workspaceSignature(ctx, workspaceId)) void serviceLock(ctx, workspaceId, () => resync(ctx, state))
  }
}

async function resync(ctx: Ctx, state: ServiceVm): Promise<void> {
  const { handle, workspaceId } = state
  if (!handle || state.synced === workspaceSignature(ctx, workspaceId)) return
  try {
    await sync(ctx, state)
  } catch (error) {
    if (!isCurrent(state, handle)) return
    console.error(`hortusd: could not update the services of workspace ${workspaceId} (${(error as Error).message}); restarting their sandbox`)
    await stopServiceVm(ctx, workspaceId, null)
    void relaunch(ctx, workspaceId)
  }
}

export async function startOrSync(ctx: Ctx, w: WorkspaceRow, commit: () => void, { reboot = false } = {}): Promise<void> {
  await serviceLock(ctx, w.id, async () => {
    const state = stateOf(ctx, w.id)
    if (reboot && state.status !== "stopped") await stopServiceVm(ctx, w.id, null, { graceful: true })
    await stopped(state)
    if (state.handle) {
      commit()
      return resync(ctx, state)
    }
    await admit(ctx, w)
    requireSlot(ctx)
    commit()
    launch(ctx, w.id)
  })
}

export const withSettledVm = <T>(ctx: Ctx, workspaceId: string, task: (vm: Vm | null) => Promise<T> | T): Promise<T> =>
  serviceLock(ctx, workspaceId, async () => {
    const state = stateOf(ctx, workspaceId)
    await stopped(state)
    if (state.status === "running") await resync(ctx, state)
    return task(state.status === "running" ? (state.handle?.vm ?? null) : null)
  })

export async function withMaintenanceVm<T>(ctx: Ctx, w: WorkspaceRow, task: (vm: Vm) => Promise<T>): Promise<T> {
  const state = stateOf(ctx, w.id)
  let { error } = state
  requireSlot(ctx)
  const handle = newHandle(state, "maintenance")
  notifyMembers(ctx, w.id)
  const watchdog = setTimeout(() => kill(handle), MAINTENANCE_MS)
  try {
    const vm = await bootOn(ctx, w, handle, false)
    const result = await task(vm)
    await shutDown(ctx, w.id, handle, 0)
    return result
  } catch (cause) {
    if (cause instanceof ApiError && cause.code === DISK_DAMAGED) {
      error = DISK_DAMAGED
      emit(ctx, "service_vm_stopped", { workspaceId: w.id, serviceError: DISK_DAMAGED })
    }
    throw cause
  } finally {
    clearTimeout(watchdog)
    kill(handle)
    await handle.gone
    if (state.handle === handle) Object.assign(state, { handle: null, status: "stopped", error, since: Date.now() })
    notifyMembers(ctx, w.id)
  }
}

function runningService(ctx: Ctx, row: ServiceRow): { state: ServiceVm; handle: Handle } {
  const state = serviceVmOf(ctx, row.workspace_id)
  if (!row.enabled) throw conflict("This service is turned off. A Workspace Admin can turn it on.")
  if (state?.status === "running" && state.handle) return { state, handle: state.handle }
  if (state?.status === "starting") throw conflict("The service sandbox is still starting. Try again in a moment.")
  const startable = !state?.error || state.error === "stopped_manually"
  throw conflict(
    ["The service sandbox is not running.", state?.error && serviceErrorText(state.error), startable && "A Workspace Admin can start it."]
      .filter(Boolean)
      .join(" "),
  )
}

const aborted = (signal?: AbortSignal) => new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }))

export async function updateContainer(ctx: Ctx, serviceId: string, options: { latest: boolean; signal?: AbortSignal; before?: () => void }): Promise<void> {
  const find = () => ctx.db.get<ServiceRow>("SELECT * FROM workspace_services WHERE id = ?", serviceId)
  const row = find()
  if (!row) throw conflict("This service no longer exists.")
  const settling = serviceVmOf(ctx, row.workspace_id)
  if (settling?.status === "starting") await Promise.race([settling.handle?.settled, aborted(options.signal)])
  options.signal?.throwIfAborted()
  await withSettledVm(ctx, row.workspace_id, () => {
    const live = find()
    if (!live) throw conflict("This service no longer exists.")
    const { state, handle } = runningService(ctx, live)
    if (state.updates.get(serviceId)?.downloads) throw conflict("A new image is being downloaded. Wait until it has finished.")
    options.before?.()
    startUpdate(ctx, state, handle, find()!, options.latest)
    notifyMembers(ctx, row.workspace_id)
  })
}

export function serviceProcess(ctx: Ctx, row: Pick<ServiceRow, "id" | "workspace_id" | "enabled">): ServiceProcess | null {
  const state = serviceVmOf(ctx, row.workspace_id)
  if (!row.enabled || state?.status !== "running") return null
  const status = state.processes.get(row.id) ?? null
  const update = state.updates.get(row.id)
  if (update) return { state: update.downloads && status ? "updating" : "starting", exitCode: status?.exitCode ?? null }
  return status
}

export function stateAfterChange(ctx: Ctx, row: ServiceRow): ServiceProcess["state"] | undefined {
  const state = serviceVmOf(ctx, row.workspace_id)
  const container = state?.containers.get(row.id)
  if (state?.status !== "running" || container?.signature === signatures(ctx, row).container) return undefined
  return container && !row.resolved_digest && !takenAway(ctx, row, container) ? "updating" : "starting"
}

export const settledService = (process: ServiceProcess | null): boolean => process?.state !== "starting" && process?.state !== "updating"

export async function servicesSettled(ctx: Ctx, workspaceId: string, signal: AbortSignal, withinMs: number): Promise<void> {
  const until = Date.now() + withinMs
  const busy = () => {
    const state = serviceVmOf(ctx, workspaceId)
    if (state?.status === "starting") return true
    return state?.status === "running" && enabledServices(ctx, workspaceId).some((row) => !settledService(serviceProcess(ctx, row)))
  }
  while (busy() && !signal.aborted && Date.now() < until) await sleep(100)
}

export function serviceSandboxViews(ctx: Ctx, viewer: UserRow): ServiceSandbox[] {
  return [...ctx.runtime.serviceVms.values()].flatMap((state) => {
    const w = getWorkspace(ctx, state.workspaceId)
    if (!w || (!isSysAdmin(viewer) && !isMember(ctx, viewer.id, w))) return []
    if (state.status === "stopped" && !state.error) return []
    const services = enabledServices(ctx, w.id).map((row: Pick<ContainerService, "name">) => row.name)
    return [{ workspaceId: w.id, status: state.status, error: state.error, since: new Date(state.since).toISOString(), services }]
  })
}

export async function autoBootServices(ctx: Ctx): Promise<void> {
  if (!ctx.config.services.enabled) return
  const order = ctx.db.all<{ workspace_id: string }>(
    "SELECT workspace_id FROM workspace_services WHERE enabled = 1 GROUP BY workspace_id ORDER BY MIN(created), workspace_id",
  )
  for (const { workspace_id } of order) await relaunch(ctx, workspace_id)
}

export async function shutdownServices(ctx: Ctx): Promise<void> {
  await Promise.all(
    [...ctx.runtime.serviceVms.keys()].map((workspaceId) => stopServiceVm(ctx, workspaceId, null, { graceful: true, maxGraceS: DAEMON_STOP_GRACE_S })),
  )
}
