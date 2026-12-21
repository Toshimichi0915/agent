import { setTimeout as sleep } from "node:timers/promises"
import type { z } from "zod"

import type { serviceSpec } from "../../shared/api.ts"
import type { ContainerService, ServiceRestart, ServiceSettings, ServiceSpec, ServiceVolume, Settings } from "../../shared/model.ts"
import { cleanSpec, maxServiceMemory, parseArgs, quoteArgs, SERVICE_FIELD_LABELS, serviceProblems, type ServiceContext } from "../../shared/services.ts"
import { serviceErrorText } from "../../shared/wording.ts"
import { imageCacheOf } from "../containers/mirror.ts"
import type { Ctx } from "../context.ts"
import { accessibleWorkspace, administeredWorkspace, getWorkspace, isWorkspaceAdmin, sandboxWorkspace, usable } from "../core/acl.ts"
import { applyChange, cancelChangeRequests, keepServiceRequests, type ApprovedChange } from "../core/change-requests.ts"
import { requireHostDisk } from "../core/disk.ts"
import { readProcessLog } from "../core/process-logs.ts"
import { credentialEnv } from "../core/resources.ts"
import { appendEvent, voidApproval } from "../core/sessions.ts"
import { newId, nowIso } from "../crypto.ts"
import { json } from "../db/index.ts"
import type { CredentialRow, ServiceRow, UserRow, VolumeRow, WorkspaceRow } from "../db/rows.ts"
import { ApiError, conflict, invalid, notFound } from "../errors.ts"
import type { Vm } from "../vm/vm.ts"
import { credentialRefs, dockerConfigProblem, usesPrivateCredential } from "./credentials.ts"
import { discardDisk, discardIfUnused, discardWithVolumes, diskUnused, hasDisk } from "./disk.ts"
import {
  dropDeletedVolumes,
  enabledServices,
  serviceLock,
  serviceMounts,
  serviceProcess,
  serviceVmOf,
  settledService,
  startOrSync,
  stopServiceVm,
  updateContainer,
  withMaintenanceVm,
  withSettledVm,
} from "./sandbox.ts"

type Actor = UserRow | "operator"
export type ServiceInput = z.output<typeof serviceSpec>

const PRUNE_MS = 100_000
const RESTART_WAIT_MS = 15_000
const SERVICE_REQUEST_CANCELLED = "Container services were turned off on this server, so the request was cancelled."

export function requireServices(ctx: Ctx): void {
  if (!ctx.config.services.enabled) throw new ApiError(409, "services_off", serviceErrorText("services_off"))
}

export const getService = (ctx: Ctx, id: string) => ctx.db.get<ServiceRow>("SELECT * FROM workspace_services WHERE id = ?", id)

export const findService = (ctx: Ctx, workspaceId: string, ref: string) =>
  ctx.db.get<ServiceRow>(
    "SELECT * FROM workspace_services WHERE workspace_id = ? AND (id = ? OR name = ?) ORDER BY id = ? DESC LIMIT 1",
    workspaceId,
    ref,
    ref,
    ref,
  )

const servicesIn = (ctx: Ctx, workspaceId: string) =>
  ctx.db.all<ServiceRow>("SELECT * FROM workspace_services WHERE workspace_id = ? ORDER BY created, id", workspaceId)

const volumesIn = (ctx: Ctx, workspaceId: string) =>
  ctx.db.all<VolumeRow>("SELECT * FROM workspace_volumes WHERE workspace_id = ? AND status = 'active' ORDER BY created, id", workspaceId)

export const volumeNamed = (ctx: Ctx, workspaceId: string, name: string) => volumesIn(ctx, workspaceId).find((volume) => volume.name === name)

const mountViews = (ctx: Ctx, serviceId: string) =>
  serviceMounts(ctx, serviceId).map((mount) => ({ volumeId: mount.volume_id, newName: "", mountPath: mount.mount_path, readOnly: !!mount.read_only }))

function usableEnvCredentials(ctx: Ctx, w: WorkspaceRow): { id: string; name: string; keys: string[]; problem: string | null }[] {
  return ctx.db
    .all<CredentialRow>(
      "SELECT c.* FROM credentials c JOIN workspace_resources l ON l.resource_id = c.id WHERE l.workspace_id = ? AND l.resource_kind = 'credential' AND c.kind = 'env'",
      w.id,
    )
    .filter((row) => usable(ctx, w, "credential", row.id))
    .map((row) => {
      const env = credentialEnv(ctx, row)
      return { id: row.id, name: row.name, keys: env.map((entry) => entry.key), problem: dockerConfigProblem(env) }
    })
}

const tidyArgs = (text: string) => quoteArgs(parseArgs(text) ?? [])

export function checkService(ctx: Ctx, w: WorkspaceRow, input: ServiceInput, serviceId?: string, switchedOffFrom?: ServiceSpec): ServiceSpec {
  const spec = cleanSpec(input)
  const services = servicesIn(ctx, w.id)
  const credentials = usableEnvCredentials(ctx, w)
  const { max_services_per_workspace, max_volumes_per_workspace, allowed_registries } = ctx.config.services
  const context: ServiceContext = {
    serviceId,
    rules: {
      allowedRegistries: allowed_registries,
      baseDomain: ctx.config.web.base_domain,
      maxVolumes: max_volumes_per_workspace,
      maxMemoryMb: maxServiceMemory(ctx.config.vm.service_mem_mb),
    },
    services: services.map((row) => ({ id: row.id, name: row.name, mounts: mountViews(ctx, row.id) })),
    volumes: volumesIn(ctx, w.id),
    credentials,
    switchedOffFrom,
  }
  const problems = serviceProblems(spec, context)
  for (const field of Object.keys(SERVICE_FIELD_LABELS) as (keyof typeof problems)[]) {
    if (problems[field]) throw invalid(`${SERVICE_FIELD_LABELS[field]}: ${problems[field]}`)
  }
  const registry = credentials.find((credential) => credential.id === spec.registryCredentialId)
  if (registry?.problem) throw invalid(`${SERVICE_FIELD_LABELS.registry}: ${registry.name} can't be used. ${registry.problem}`)
  if (!serviceId && services.length >= max_services_per_workspace)
    throw conflict(`A workspace can have at most ${max_services_per_workspace} services. Delete one first.`)
  return { ...spec, entrypoint: tidyArgs(spec.entrypoint), command: tidyArgs(spec.command) }
}

export function checkServiceChange(ctx: Ctx, w: WorkspaceRow, service: ServiceRow, input: Settings<ServiceInput>): ServiceSpec {
  return checkService(ctx, w, input, service.id, service.enabled && !input.enabled ? specOf(ctx, service) : undefined)
}

const args = (text: string) => {
  const list = parseArgs(text)
  return list?.length ? JSON.stringify(list) : null
}

const columns = (spec: ServiceSpec) =>
  [
    ["name", spec.name],
    ["image", spec.image],
    ["entrypoint", args(spec.entrypoint)],
    ["command", args(spec.command)],
    ["ports", JSON.stringify(spec.ports)],
    ["env_vars", JSON.stringify(Object.fromEntries(spec.env.map(({ key, value }) => [key, value])))],
    ["credential_ids", JSON.stringify(spec.credentialIds)],
    ["registry_credential_id", spec.registryCredentialId],
    ["healthcheck_cmd", spec.healthcheck || null],
    ["memory_mb", spec.memoryMb],
    ["stop_grace_s", spec.stopGraceS],
  ] as const

function writeMounts(ctx: Ctx, row: Pick<ServiceRow, "id" | "workspace_id">, spec: ServiceSpec, userId: string): void {
  const now = nowIso()
  noteLastService(ctx, row.id, spec.name)
  ctx.db.run("DELETE FROM workspace_service_volumes WHERE service_id = ?", row.id)
  for (const mount of spec.mounts) {
    const volumeId = mount.volumeId ?? newId("vol")
    if (!mount.volumeId)
      ctx.db.run(
        "INSERT INTO workspace_volumes (id, workspace_id, name, created_by_user_id, created, updated) VALUES (?, ?, ?, ?, ?, ?)",
        volumeId,
        row.workspace_id,
        mount.newName,
        userId,
        now,
        now,
      )
    ctx.db.run(
      "INSERT INTO workspace_service_volumes (service_id, workspace_id, volume_id, mount_path, read_only) VALUES (?, ?, ?, ?, ?)",
      row.id,
      row.workspace_id,
      volumeId,
      mount.mountPath,
      mount.readOnly ? 1 : 0,
    )
  }
  noteLastService(ctx, row.id, spec.name)
}

function noteLastService(ctx: Ctx, serviceId: string, name: string): void {
  ctx.db.run(
    "UPDATE workspace_volumes SET last_service_name = ?, updated = ? WHERE last_service_name IS NOT ? AND id IN (SELECT volume_id FROM workspace_service_volumes WHERE service_id = ?)",
    name,
    nowIso(),
    name,
    serviceId,
  )
}

export async function addService(
  ctx: Ctx,
  w: WorkspaceRow,
  createdBy: string,
  input: ServiceInput,
  enabled: boolean,
  after: (serviceId: string) => void = () => {},
): Promise<string> {
  const id = newId("svc")
  const commit = () =>
    ctx.db.tx(() => {
      const live = getWorkspace(ctx, w.id)
      if (!live) throw notFound("Workspace")
      const spec = checkService(ctx, live, input)
      const fields = columns(spec)
      const now = nowIso()
      ctx.db.run(
        `INSERT INTO workspace_services (id, workspace_id, created_by_user_id, enabled, created, updated, ${fields.map(([column]) => column).join(", ")})
         VALUES (?, ?, ?, ?, ?, ?, ${fields.map(() => "?").join(", ")})`,
        id,
        w.id,
        createdBy,
        enabled ? 1 : 0,
        now,
        now,
        ...fields.map(([, value]) => value),
      )
      writeMounts(ctx, { id, workspace_id: w.id }, spec, createdBy)
      after(id)
    })
  if (enabled) await startOrSync(ctx, w, commit)
  else await serviceLock(ctx, w.id, commit)
  return id
}

export async function createService(ctx: Ctx, actor: UserRow, workspaceId: string, input: ServiceInput & { enabled: boolean }): Promise<string> {
  requireServices(ctx)
  const w = administeredWorkspace(ctx, actor, workspaceId)
  checkService(ctx, w, input)
  return addService(ctx, w, actor.id, input, input.enabled)
}

const administered = (ctx: Ctx, actor: Actor, workspaceId: string): WorkspaceRow =>
  actor === "operator" ? sandboxWorkspace(ctx, actor, workspaceId) : administeredWorkspace(ctx, actor, workspaceId)

function memberService(ctx: Ctx, actor: Actor, workspaceId: string, serviceId: string): { service: ServiceRow; w: WorkspaceRow } {
  const w = actor === "operator" ? sandboxWorkspace(ctx, actor, workspaceId) : accessibleWorkspace(ctx, actor, workspaceId)
  const service = getService(ctx, serviceId)
  if (service?.workspace_id !== w.id) throw notFound("Service")
  return { service, w }
}

function administeredService(ctx: Ctx, actor: Actor, workspaceId: string, serviceId: string): { service: ServiceRow; w: WorkspaceRow } {
  administered(ctx, actor, workspaceId)
  return memberService(ctx, actor, workspaceId, serviceId)
}

export async function updateService(
  ctx: Ctx,
  actor: UserRow,
  workspaceId: string,
  serviceId: string,
  input: ServiceInput & { enabled: boolean },
): Promise<void> {
  const { service, w } = administeredService(ctx, actor, workspaceId, serviceId)
  await changeService(ctx, w, service, actor.id, input)
}

export async function changeService(
  ctx: Ctx,
  w: WorkspaceRow,
  service: ServiceRow,
  changedBy: string,
  input: Settings<ServiceInput>,
  approved?: ApprovedChange<Settings<ServiceSpec>>,
): Promise<void> {
  requireServices(ctx)
  checkServiceChange(ctx, w, service, input)
  const commit = () =>
    ctx.db.tx(() => {
      const live = getService(ctx, service.id)
      const lw = getWorkspace(ctx, w.id)
      if (!live || !lw) throw notFound("Service")
      const spec = checkServiceChange(ctx, lw, live, input)
      const fields = columns(spec)
      const write = () => {
        ctx.db.run(
          `UPDATE workspace_services SET ${fields.map(([column]) => `${column} = ?`).join(", ")}, resolved_digest = ?, last_error = ?, enabled = ?, updated = ?, revision = revision + 1 WHERE id = ?`,
          ...fields.map(([, value]) => value),
          spec.image === live.image ? live.resolved_digest : null,
          input.enabled || approved ? null : live.last_error,
          input.enabled ? 1 : 0,
          nowIso(),
          live.id,
        )
        writeMounts(ctx, live, spec, changedBy)
      }
      const settings = { before: serviceSettingsOf(ctx, live), after: { ...spec, enabled: input.enabled } }
      applyChange(ctx, { what: "service", id: live.id, revision: live.revision }, settings, write, approved)
    })
  if (input.enabled && !service.enabled) return startOrSync(ctx, w, commit)
  await serviceLock(ctx, w.id, () => {
    commit()
    discardIfUnused(ctx, w.id)
  })
}

export async function setServiceEnabled(ctx: Ctx, actor: UserRow, workspaceId: string, serviceId: string, enabled: boolean): Promise<void> {
  const { w } = administeredService(ctx, actor, workspaceId, serviceId)
  if (!enabled) {
    ctx.db.tx(() => {
      const off = ctx.db.run(
        "UPDATE workspace_services SET enabled = 0, revision = revision + 1, updated = ? WHERE id = ? AND enabled = 1",
        nowIso(),
        serviceId,
      )
      if (off.changes) cancelChangeRequests(ctx, "service", serviceId)
    })
    return serviceLock(ctx, w.id, () => discardIfUnused(ctx, w.id))
  }
  requireServices(ctx)
  const check = () => {
    const live = getService(ctx, serviceId)
    const lw = getWorkspace(ctx, w.id)
    if (!live || !lw) throw notFound("Service")
    checkService(ctx, lw, specOf(ctx, live), serviceId)
  }
  check()
  await startOrSync(ctx, w, () =>
    ctx.db.tx(() => {
      check()
      const { enabled } = getService(ctx, serviceId)!
      ctx.db.run("UPDATE workspace_services SET enabled = 1, last_error = NULL, revision = revision + 1, updated = ? WHERE id = ?", nowIso(), serviceId)
      if (enabled) keepServiceRequests(ctx, serviceId)
      else cancelChangeRequests(ctx, "service", serviceId)
    }),
  )
}

export async function deleteService(ctx: Ctx, actor: UserRow, workspaceId: string, serviceId: string): Promise<void> {
  const { service, w } = administeredService(ctx, actor, workspaceId, serviceId)
  ctx.db.tx(() => {
    noteLastService(ctx, service.id, service.name)
    ctx.db.run("DELETE FROM workspace_services WHERE id = ?", service.id)
    cancelChangeRequests(ctx, "service", service.id, "deleted")
  })
  ctx.runtime.serviceLogs.delete(service.id)
  await serviceLock(ctx, w.id, () => discardIfUnused(ctx, w.id))
}

const recreate = (ctx: Ctx, serviceId: string, settleRequests: () => void) =>
  ctx.db.tx(() => {
    ctx.db.run("UPDATE workspace_services SET revision = revision + 1, last_error = NULL WHERE id = ?", serviceId)
    settleRequests()
  })

export async function restartService(ctx: Ctx, actor: Actor, workspaceId: string, serviceId: string, signal?: AbortSignal): Promise<ServiceRestart> {
  return restartContainer(ctx, memberService(ctx, actor, workspaceId, serviceId).service, signal)
}

export async function restartContainer(ctx: Ctx, service: ServiceRow, signal?: AbortSignal): Promise<ServiceRestart> {
  await updateContainer(ctx, service.id, { latest: false, signal, before: () => recreate(ctx, service.id, () => keepServiceRequests(ctx, service.id)) })
  const until = Date.now() + RESTART_WAIT_MS + service.stop_grace_s * 1000
  const read = (): ServiceRestart => {
    const row = getService(ctx, service.id)
    return { process: row ? serviceProcess(ctx, row) : null, lastError: row?.last_error ?? null }
  }
  while (!settledService(read().process) && !signal?.aborted && Date.now() < until) await sleep(100)
  return read()
}

export async function updateServiceImage(ctx: Ctx, actor: Actor, workspaceId: string, serviceId: string): Promise<void> {
  const { service, w } = administeredService(ctx, actor, workspaceId, serviceId)
  requireServices(ctx)
  checkService(ctx, w, specOf(ctx, service), serviceId)
  imageCacheOf(ctx).forgetTag(service.image)
  await updateContainer(ctx, serviceId, { latest: true, before: () => recreate(ctx, serviceId, () => cancelChangeRequests(ctx, "service", serviceId)) })
}

export function serviceLogs(ctx: Ctx, actor: Actor, workspaceId: string, serviceId: string, after: number) {
  const { service } = memberService(ctx, actor, workspaceId, serviceId)
  return readProcessLog(ctx.runtime.serviceLogs, service.id, after)
}

export function serviceLogsArePrivate(ctx: Ctx, service: ServiceRow): boolean {
  if (ctx.runtime.serviceLogs.get(service.id)?.privateEnv || serviceVmOf(ctx, service.workspace_id)?.privateEnv) return true
  return usesPrivateCredential(ctx, [service, ...enabledServices(ctx, service.workspace_id)])
}

export function serviceRestartNeedsCheck(ctx: Ctx, w: WorkspaceRow): boolean {
  return !!w.service_allow_internal_egress || enabledServices(ctx, w.id).some((row) => credentialRefs(row).length > 0)
}

function startableWorkspace(ctx: Ctx, actor: Actor, workspaceId: string): WorkspaceRow {
  const w = sandboxWorkspace(ctx, actor, workspaceId)
  requireServices(ctx)
  if (!enabledServices(ctx, w.id).length) throw conflict("This workspace has no service turned on. Turn one on first.")
  return w
}

export async function startServiceSandbox(ctx: Ctx, actor: Actor, workspaceId: string): Promise<void> {
  await startOrSync(ctx, startableWorkspace(ctx, actor, workspaceId), () => {})
}

export async function stopServiceSandbox(ctx: Ctx, actor: Actor, workspaceId: string): Promise<void> {
  const w = sandboxWorkspace(ctx, actor, workspaceId)
  const byAdmin = actor !== "operator" && isWorkspaceAdmin(ctx, actor.id, w)
  const stop = async () => {
    const state = serviceVmOf(ctx, w.id)
    if (state?.status === "stopped" && (state.error || !enabledServices(ctx, w.id).length)) return
    await stopServiceVm(ctx, w.id, byAdmin ? "stopped_manually" : "stopped_by_system_admin", {
      graceful: true,
      notify: byAdmin ? undefined : "service_vm_stopped",
    })
  }
  await Promise.all([serviceVmOf(ctx, w.id)?.status === "starting" && stop(), serviceLock(ctx, w.id, stop)])
}

export async function rebootServiceSandbox(ctx: Ctx, actor: Actor, workspaceId: string): Promise<void> {
  await startOrSync(ctx, startableWorkspace(ctx, actor, workspaceId), () => {}, { reboot: true })
}

const diskDamaged = (ctx: Ctx, workspaceId: string) => serviceVmOf(ctx, workspaceId)?.error === "service_disk_fsck_failed"

function requireMaintenance(ctx: Ctx, w: WorkspaceRow): void {
  if (!ctx.config.services.enabled)
    throw conflict(
      "Container services are turned off on this server, so unused images can't be removed. To free up the space, turn off every service and delete every volume, or reset the services disk.",
    )
  if (diskDamaged(ctx, w.id)) throw conflict("The services disk is damaged. Reset it instead.")
  requireHostDisk(ctx)
}

export async function deleteVolume(ctx: Ctx, actor: Actor, workspaceId: string, volumeId: string): Promise<void> {
  const w = administered(ctx, actor, workspaceId)
  await withSettledVm(ctx, w.id, async (vm) => {
    const volume = volumesIn(ctx, w.id).find((row) => row.id === volumeId)
    if (!volume) throw notFound("Volume")
    const users = ctx.db.all<{ name: string }>(
      "SELECT s.name FROM workspace_services s JOIN workspace_service_volumes v ON v.service_id = s.id WHERE v.volume_id = ? ORDER BY s.name",
      volumeId,
    )
    if (users.length) throw conflict(`${volume.name} is used by ${users.map((user) => user.name).join(", ")}. Remove it there first.`)
    ctx.db.tx(() => ctx.db.run("UPDATE workspace_volumes SET status = 'deleting', updated = ? WHERE id = ?", nowIso(), volumeId))
    if (vm) return dropDeletedVolumes(ctx, w.id, vm)
    if (serviceVmOf(ctx, w.id)?.status === "starting") return
    if (!hasDisk(ctx, w.id) || diskUnused(ctx, w.id)) return discardWithVolumes(ctx, w.id)
    if (!ctx.config.services.enabled || diskDamaged(ctx, w.id)) return
    await withMaintenanceVm(ctx, w, (offline) => dropDeletedVolumes(ctx, w.id, offline)).catch((error: Error) =>
      console.error(`hortusd: the data of volume ${volumeId} stays until workspace ${w.id}'s services start again: ${error.message}`),
    )
  })
}

export async function pruneImages(ctx: Ctx, actor: Actor, workspaceId: string): Promise<number> {
  const w = administered(ctx, actor, workspaceId)
  const prune = async (vm: Vm) => {
    const keep = servicesIn(ctx, w.id).flatMap((row) => row.resolved_digest ?? [])
    return (await vm.exec.call("images_prune", { keep }, AbortSignal.timeout(PRUNE_MS))).bytes
  }
  return withSettledVm(ctx, w.id, (vm) => {
    const state = serviceVmOf(ctx, w.id)
    if (vm) {
      if (state?.updates.size) throw conflict("An image is being downloaded. Try again when it has finished.")
      return prune(vm)
    }
    if (state?.status === "starting") throw conflict("The service sandbox is starting. Try again in a moment.")
    if (!hasDisk(ctx, w.id) || diskUnused(ctx, w.id)) {
      discardWithVolumes(ctx, w.id)
      return 0
    }
    requireMaintenance(ctx, w)
    return withMaintenanceVm(ctx, w, async (offline) => {
      await dropDeletedVolumes(ctx, w.id, offline)
      return prune(offline)
    })
  })
}

export async function resetServicesDisk(ctx: Ctx, actor: Actor, workspaceId: string, force: boolean): Promise<void> {
  const w = administered(ctx, actor, workspaceId)
  await withSettledVm(ctx, w.id, () => {
    const state = serviceVmOf(ctx, w.id)
    if (state?.handle || state?.retry) throw conflict("Stop the service sandbox first.")
    const unused = diskUnused(ctx, w.id)
    if (!unused && !diskDamaged(ctx, w.id) && ctx.config.services.enabled)
      throw conflict("A Workspace Admin has to turn off every service and delete every volume on the Services page first.")
    if (!unused && !force)
      throw conflict(
        "Resetting the services disk turns off every service and deletes every volume with its data. To do that, confirm it, or add --force on the command line.",
      )
    ctx.db.tx(() => {
      if (!unused) {
        ctx.db.run(
          "UPDATE workspace_services SET enabled = 0, last_error = 'disk_reset', revision = revision + 1, updated = ? WHERE workspace_id = ?",
          nowIso(),
          w.id,
        )
        ctx.db.run("DELETE FROM workspace_service_volumes WHERE workspace_id = ?", w.id)
        for (const { id } of servicesIn(ctx, w.id)) cancelChangeRequests(ctx, "service", id)
      }
      ctx.db.run("UPDATE workspace_services SET resolved_digest = NULL WHERE workspace_id = ?", w.id)
      ctx.db.run("DELETE FROM workspace_volumes WHERE workspace_id = ?", w.id)
    })
    discardDisk(ctx, w.id)
    if (state) state.error = null
  })
}

export function voidServiceApprovals(ctx: Ctx): void {
  if (ctx.config.services.enabled) return
  for (const { id } of ctx.db.all<{ id: string }>("SELECT id FROM approvals WHERE status = 'pending' AND kind IN ('service_register', 'service_update')")) {
    ctx.db.tx(() => {
      const session = voidApproval(ctx, id, "services_off")
      if (session) appendEvent(ctx, session, "system_notice", { text: SERVICE_REQUEST_CANCELLED })
    })
  }
}

export function serviceSettings(ctx: Ctx): ServiceSettings {
  const { services, vm, containers } = ctx.config
  return {
    enabled: services.enabled,
    maxServicesPerWorkspace: services.max_services_per_workspace,
    maxVolumesPerWorkspace: services.max_volumes_per_workspace,
    allowedRegistries: services.allowed_registries,
    maxSandboxes: vm.max_service,
    cpus: vm.service_cpus,
    memMb: vm.service_mem_mb,
    temporaryContainers: containers.execution_podman_enabled,
  }
}

export const serviceSettingsOf = (ctx: Ctx, row: ServiceRow): Settings<ServiceSpec> => ({ ...specOf(ctx, row), enabled: !!row.enabled })

const specOf = (ctx: Ctx, row: ServiceRow): ServiceSpec => ({
  name: row.name,
  image: row.image,
  entrypoint: row.entrypoint ? quoteArgs(json(row.entrypoint)) : "",
  command: row.command ? quoteArgs(json(row.command)) : "",
  ports: json(row.ports),
  env: Object.entries(json<Record<string, string>>(row.env_vars)).map(([key, value]) => ({ key, value })),
  credentialIds: json(row.credential_ids),
  registryCredentialId: row.registry_credential_id,
  healthcheck: row.healthcheck_cmd ?? "",
  memoryMb: row.memory_mb,
  stopGraceS: row.stop_grace_s,
  mounts: mountViews(ctx, row.id),
})

export function serviceViews(ctx: Ctx, workspaceIds: string[]): ContainerService[] {
  return workspaceIds
    .flatMap((id) => servicesIn(ctx, id))
    .map((row) => ({
      ...serviceSettingsOf(ctx, row),
      id: row.id,
      workspaceId: row.workspace_id,
      createdBy: row.created_by_user_id,
      resolvedDigest: row.resolved_digest,
      lastError: row.last_error,
      process: serviceProcess(ctx, row),
      created: row.created,
      updated: row.updated,
    }))
}

export function volumeViews(ctx: Ctx, workspaceIds: string[]): ServiceVolume[] {
  return workspaceIds.flatMap((workspaceId) =>
    volumesIn(ctx, workspaceId).map((row) => ({
      id: row.id,
      workspaceId,
      name: row.name,
      lastServiceName: row.last_service_name,
      createdBy: row.created_by_user_id,
      sizeBytes: serviceVmOf(ctx, workspaceId)?.sizes.get(row.id) ?? null,
      created: row.created,
      updated: row.updated,
    })),
  )
}
