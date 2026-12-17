import { existsSync, mkdirSync, readdirSync, renameSync } from "node:fs"
import { dirname, join } from "node:path"

import type { CidrRule } from "../../shared/model.ts"
import type { Ctx } from "../context.ts"
import { newId, nowIso } from "../crypto.ts"
import type { UserRow } from "../db/rows.ts"
import { destroyCheckVm } from "../engine/checkvm.ts"
import { conflict, forbidden, invalid, notFound } from "../errors.ts"
import { now, paced, removeTree } from "../fs-safe.ts"
import { checkPresetChoice } from "../llm/presets.ts"
import { normalCidr } from "../net/firewall.ts"
import { discardDisk } from "../services/disk.ts"
import { serviceLock, stopServiceVm } from "../services/sandbox.ts"
import { removeHomes, SAY, stopShells } from "../ssh/shells.ts"
import { forgetLogs, stopWebVm } from "../web/sandbox.ts"
import { getWorkspace, isMember, isSysAdmin, isWorkspaceAdmin, requireActive, requireSysAdmin } from "./acl.ts"
import { checkInstructions } from "./library.ts"
import { checkTimeLimit, rearmTimeLimits } from "./sessions.ts"

export const CACHE_DIRS = ["xdg", "cargo", "gomod", "npm", "pip"]
const TRASH_PREFIX = ".deleted-"

function workspaceName(ctx: Ctx, raw: string, owner: { kind: string; id: string }, exceptId = ""): string {
  const name = raw.trim()
  if (!name || name.length > 64) throw invalid("Workspace names use 1–64 characters.")
  if (ctx.db.get("SELECT 1 FROM workspaces WHERE owner_kind = ? AND owner_id = ? AND name = ? AND id != ?", owner.kind, owner.id, name, exceptId)) {
    throw conflict("This owner already has a workspace with that name.")
  }
  return name
}

export function createWorkspaceDirs(fsPath: string): void {
  for (const dir of ["workspace", "uploads", ...CACHE_DIRS.map((d) => join("cache", d))]) mkdirSync(join(fsPath, dir), { recursive: true, mode: 0o700 })
}

export function createWorkspace(
  ctx: Ctx,
  actor: UserRow,
  input: { name: string; ownerKind: "user" | "group"; ownerId: string; modelPresetId?: string | null },
): string {
  const id = newId("w")
  const fsPath = join(ctx.workspacesRoot(), id)
  createWorkspaceDirs(fsPath)
  try {
    ctx.db.tx(() => {
      const live = requireActive(ctx, actor.id)
      const selfService = input.ownerKind === "user" && input.ownerId === live.id
      if (!selfService) requireSysAdmin(ctx, live)
      if (!ctx.db.get(`SELECT 1 FROM ${input.ownerKind === "group" ? "groups" : "users"} WHERE id = ?`, input.ownerId)) throw notFound("Owner")
      if (selfService && !isSysAdmin(live)) {
        const owned = ctx.db.get<{ n: number }>("SELECT count(*) AS n FROM workspaces WHERE owner_kind = 'user' AND owner_id = ?", live.id)!.n
        const max = ctx.config.limits.max_personal_workspaces_per_user
        if (owned >= max) throw conflict(`You can have up to ${max} personal workspaces. Delete one first.`)
      }
      const name = workspaceName(ctx, input.name, { kind: input.ownerKind, id: input.ownerId })
      if (input.modelPresetId) checkPresetChoice(ctx, live, input.modelPresetId, null)
      const daily = ctx.config.limits.default_workspace_daily_usd
      const now = nowIso()
      ctx.db.run(
        "INSERT INTO workspaces (id, name, owner_kind, owner_id, fs_path, quota_mb, max_daily_usd, daily_usd, created, model_preset_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        id,
        name,
        input.ownerKind,
        input.ownerId,
        fsPath,
        ctx.config.workspaces.default_quota_mb,
        daily,
        daily,
        now,
        input.modelPresetId ?? null,
      )
      const dataSourceId = newId("ds")
      ctx.db.run(
        "INSERT INTO data_sources (id, name, kind, owner_workspace_id, confidentiality, integrity, created) VALUES (?, ?, 'workspace_logs', ?, 'PRIVATE', 'TAINTED', ?)",
        dataSourceId,
        `workspace-logs:${id}`,
        id,
        now,
      )
      ctx.db.run("INSERT INTO workspace_resources (workspace_id, resource_kind, resource_id) VALUES (?, 'data_source', ?)", id, dataSourceId)
    })
  } catch (e) {
    now(removeTree(fsPath))
    throw e
  }
  return id
}

export type WorkspacePatch = {
  name?: string
  alwaysEnableSafetyChecks?: boolean
  approvalPolicy?: "actor_or_admin" | "any_member"
  dailyUsd?: number
  defaultSessionUsd?: number | null
  defaultPlanTimeLimitMin?: number | null
  defaultExecutionTimeLimitMin?: number | null
  quotaMb?: number
  maxDailyUsd?: number
  egressAllowCidrs?: CidrRule[]
  sshEnabled?: boolean
  sshAllowInternalEgress?: boolean
  webAllowInternalEgress?: boolean
  serviceAllowInternalEgress?: boolean
  customInstructions?: string
}

const ADMIN_FIELDS = [
  "name",
  "alwaysEnableSafetyChecks",
  "approvalPolicy",
  "dailyUsd",
  "defaultSessionUsd",
  "defaultPlanTimeLimitMin",
  "defaultExecutionTimeLimitMin",
  "sshEnabled",
  "customInstructions",
] as const
const SYSADMIN_FIELDS = [
  "quotaMb",
  "maxDailyUsd",
  "egressAllowCidrs",
  "sshAllowInternalEgress",
  "webAllowInternalEgress",
  "serviceAllowInternalEgress",
] as const

export const NOT_A_CIDR = (text: string) => `"${text}" is not a CIDR range. Write it in full, like 10.0.0.0/8 or 203.0.113.7/32.`

export function normalizeCidrs(rules: CidrRule[]): CidrRule[] {
  return rules.map((rule) => {
    const cidr = normalCidr(rule.cidr.trim())
    if (!cidr) throw invalid(NOT_A_CIDR(rule.cidr))
    if (rule.ports?.includes(53)) throw invalid("Port 53 can't be opened: DNS always goes through hortus's own resolver.")
    return rule.ports?.length ? { cidr, ports: [...new Set(rule.ports)].sort((a, b) => a - b) } : { cidr }
  })
}

export function updateWorkspace(ctx: Ctx, actor: UserRow, id: string, patch: WorkspacePatch): void {
  ctx.db.tx(() => {
    const live = requireActive(ctx, actor.id)
    const w = getWorkspace(ctx, id)
    const has = (fields: readonly (keyof WorkspacePatch)[]) => fields.some((f) => patch[f] !== undefined)
    if (!w || (!isSysAdmin(live) && !isMember(ctx, live.id, w))) throw notFound("Workspace")
    if (has(SYSADMIN_FIELDS)) requireSysAdmin(ctx, live)
    if (has(ADMIN_FIELDS) && !isWorkspaceAdmin(ctx, live.id, w)) throw forbidden("Only a Workspace Admin can change these settings.")

    const positive = (n: number, what: string) => {
      if (!(Number.isFinite(n) && n > 0)) throw invalid(`${what} must be greater than zero.`)
      return n
    }
    const maxDaily = patch.maxDailyUsd === undefined ? w.max_daily_usd : positive(patch.maxDailyUsd, "The daily ceiling")
    let daily = patch.dailyUsd === undefined ? w.daily_usd : positive(patch.dailyUsd, "The daily budget")
    if (patch.dailyUsd !== undefined && daily > maxDaily) throw invalid(`The daily budget can't exceed the $${maxDaily} ceiling set by a System Admin.`)
    daily = Math.min(daily, maxDaily)
    let sessionUsd = patch.defaultSessionUsd === undefined ? w.default_session_usd : patch.defaultSessionUsd
    if (patch.defaultSessionUsd != null) {
      if (positive(patch.defaultSessionUsd, "The per-session budget") > daily) throw invalid("The per-session budget can't exceed the daily budget.")
    }
    if (sessionUsd != null) sessionUsd = Math.min(sessionUsd, daily)
    const planMin = patch.defaultPlanTimeLimitMin === undefined ? w.default_plan_time_limit_min : checkTimeLimit(patch.defaultPlanTimeLimitMin)
    const executionMin =
      patch.defaultExecutionTimeLimitMin === undefined ? w.default_execution_time_limit_min : checkTimeLimit(patch.defaultExecutionTimeLimitMin)
    const quota = patch.quotaMb === undefined ? w.quota_mb : patch.quotaMb
    if (!(Number.isInteger(quota) && quota > 0)) throw invalid("The disk quota must be a whole number of MB greater than zero.")
    const egress = patch.egressAllowCidrs === undefined ? w.egress_allow_cidrs : JSON.stringify(normalizeCidrs(patch.egressAllowCidrs))
    const sshEnabled = patch.sshEnabled === undefined ? w.ssh_enabled : patch.sshEnabled ? 1 : 0
    const sshInternal = patch.sshAllowInternalEgress === undefined ? w.ssh_allow_internal_egress : patch.sshAllowInternalEgress ? 1 : 0
    const webInternal = patch.webAllowInternalEgress === undefined ? w.web_allow_internal_egress : patch.webAllowInternalEgress ? 1 : 0
    const serviceInternal = patch.serviceAllowInternalEgress === undefined ? w.service_allow_internal_egress : patch.serviceAllowInternalEgress ? 1 : 0
    const instructions =
      patch.customInstructions === undefined ? w.custom_instructions : checkInstructions(patch.customInstructions, "The workspace's custom instructions")

    ctx.db.run(
      `UPDATE workspaces SET name = ?, always_enable_safety_checks = ?, approval_policy = ?, max_daily_usd = ?, daily_usd = ?, default_session_usd = ?,
         default_plan_time_limit_min = ?, default_execution_time_limit_min = ?, quota_mb = ?, egress_allow_cidrs = ?, ssh_enabled = ?, ssh_allow_internal_egress = ?, web_allow_internal_egress = ?, service_allow_internal_egress = ?,
         custom_instructions = ? WHERE id = ?`,
      patch.name === undefined ? w.name : workspaceName(ctx, patch.name, { kind: w.owner_kind, id: w.owner_id }, w.id),
      (patch.alwaysEnableSafetyChecks ?? !!w.always_enable_safety_checks) ? 1 : 0,
      patch.approvalPolicy ?? w.approval_policy,
      maxDaily,
      daily,
      sessionUsd,
      planMin,
      executionMin,
      quota,
      egress,
      sshEnabled,
      sshInternal,
      webInternal,
      serviceInternal,
      instructions,
      id,
    )
    const networkChanged =
      egress !== w.egress_allow_cidrs ||
      sshInternal !== w.ssh_allow_internal_egress ||
      webInternal !== w.web_allow_internal_egress ||
      serviceInternal !== w.service_allow_internal_egress
    if (networkChanged) {
      ctx.db.after(() => {
        ctx.runtime.connections.reevaluate()
        ctx.runtime.clearWebCache()
      })
    }
    if (planMin !== w.default_plan_time_limit_min || executionMin !== w.default_execution_time_limit_min) ctx.db.after(() => rearmTimeLimits(ctx, id))
    if (!sshEnabled && w.ssh_enabled) ctx.db.after(() => stopShells(ctx, (shell) => shell.workspaceId === id, SAY.sshOff))
  })
}

export function sweepTrash(ctx: Ctx): Promise<void[]> {
  const root = ctx.workspacesRoot()
  const leftovers = existsSync(root) ? readdirSync(root).filter((name) => name.startsWith(TRASH_PREFIX)) : []
  return Promise.all(leftovers.map((name) => paced(removeTree(join(root, name)))))
}

export async function deleteWorkspace(ctx: Ctx, actor: UserRow, id: string): Promise<void> {
  const live = requireActive(ctx, actor.id)
  const w = getWorkspace(ctx, id)
  if (!w || (!isSysAdmin(live) && !isMember(ctx, live.id, w))) throw notFound("Workspace")
  const ownsPersonal = w.owner_kind === "user" && w.owner_id === live.id
  if (!ownsPersonal) requireSysAdmin(ctx, live)

  const { runtime, db } = ctx
  runtime.deletingWorkspaces.add(id)
  try {
    const sessionIds = db.all<{ id: string }>("SELECT id FROM sessions WHERE workspace_id = ?", id).map((r) => r.id)
    const dataSource = db.get<{ id: string }>("SELECT id FROM data_sources WHERE owner_workspace_id = ?", id)
    for (const sessionId of sessionIds) runtime.killSession(sessionId)
    runtime.destroyInspectVm(id)
    runtime.destroyLoginVms((vm) => vm.workspaceId === id)
    stopShells(ctx, (shell) => shell.workspaceId === id, SAY.workspaceDeleted)
    void stopWebVm(ctx, id, null)
    runtime.webVms.delete(id)
    destroyCheckVm(ctx, id, "workspace_deleted")
    const servicesStopped = stopServiceVm(ctx, id, null)
    forgetLogs(ctx, (_, log) => log.workspaceId === id)
    db.tx(() => {
      if (dataSource) db.run("DELETE FROM data_source_documents WHERE data_source_id = ?", dataSource.id)
      db.run("DELETE FROM workspace_services WHERE workspace_id = ?", id)
      db.run("DELETE FROM workspaces WHERE id = ?", id)
      db.run("DELETE FROM workspace_resources WHERE workspace_id = ? OR (resource_kind = 'data_source' AND resource_id = ?)", id, dataSource?.id ?? "")
      db.run("DELETE FROM resource_acls WHERE resource_kind = 'data_source' AND resource_id = ?", dataSource?.id ?? "")
      db.run("DELETE FROM notification_channels WHERE owner_kind = 'workspace' AND owner_id = ?", id)
    })
    const trash = join(dirname(w.fs_path), `${TRASH_PREFIX}${id}`)
    if (existsSync(w.fs_path)) renameSync(w.fs_path, trash)
    if (dataSource) now(removeTree(join(ctx.paths.dataSourceBlobs, dataSource.id)))
    for (const sessionId of sessionIds) now(removeTree(join(ctx.paths.sessionBlobs, sessionId)))
    for (const [serviceId, log] of runtime.serviceLogs) if (log.workspaceId === id) runtime.serviceLogs.delete(serviceId)
    const removeServices = async () => {
      await servicesStopped
      await serviceLock(ctx, id, () => discardDisk(ctx, id))
      runtime.serviceVms.delete(id)
      runtime.serviceAddresses.delete(id)
    }
    await Promise.all([paced(removeTree(trash)), removeHomes(ctx, id), removeServices()])
    runtime.mutationGen.delete(id)
    void runtime.dispatchers.get(`workspace:${id}`)?.destroy()
    runtime.dispatchers.delete(`workspace:${id}`)
    runtime.usage.delete(id)
  } finally {
    runtime.deletingWorkspaces.delete(id)
  }
}
