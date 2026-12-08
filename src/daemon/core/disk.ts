import { join } from "node:path"

import type { Ctx } from "../context.ts"
import type { SessionRow, WorkspaceRow } from "../db/rows.ts"
import { destroyCheckVm } from "../engine/checkvm.ts"
import { ApiError } from "../errors.ts"
import { measure, paced } from "../fs-safe.ts"
import type { DiskUsage } from "../runtime.ts"
import { homeUsage, SAY, stopShells } from "../ssh/shells.ts"
import { hostDiskLow } from "../vm/vm.ts"
import { stopWebVm } from "../web/sandbox.ts"
import { getWorkspace } from "./acl.ts"
import { emit } from "./notify.ts"
import { failSession, NON_TERMINAL_SQL } from "./sessions.ts"

const MB = 1024 * 1024
const USAGE_MAX_AGE_MS = 5000

export async function measureTree(root: string): Promise<number> {
  const total = { bytes: 0 }
  await paced(measure(root, total))
  return total.bytes
}

export function workspaceUsage(ctx: Ctx, w: WorkspaceRow, maxAgeMs = USAGE_MAX_AGE_MS): Promise<DiskUsage> {
  const cached = ctx.runtime.usage.get(w.id)
  if (cached && Date.now() - cached.at < maxAgeMs) return cached.value
  const buckets = Promise.all(["workspace", "cache", "uploads"].map((bucket) => measureTree(join(w.fs_path, bucket))))
  const value = Promise.all([buckets, homeUsage(ctx, w.id, measureTree)]).then(([[workspace, cache, uploads], shellHomes]) => ({
    workspace: workspace!,
    cache: cache!,
    uploads: uploads!,
    shell: Object.values(shellHomes).reduce((sum, bytes) => sum + bytes, 0),
    shellHomes,
  }))
  ctx.runtime.usage.set(w.id, { at: Date.now(), value })
  value.catch(() => ctx.runtime.usage.get(w.id)?.value === value && ctx.runtime.usage.delete(w.id))
  return value
}

export const totalBytes = (usage: DiskUsage) => usage.workspace + usage.cache + usage.uploads + usage.shell
export const quotaBytes = (w: WorkspaceRow) => w.quota_mb * MB

export const hostDiskError = () => new ApiError(507, "host_disk_low", "The server is low on disk space. Ask a System Admin to free some up.")

export function requireHostDisk(ctx: Ctx): void {
  if (hostDiskLow(ctx)) throw hostDiskError()
}

export async function admitWorkspaceVm(ctx: Ctx, w: WorkspaceRow): Promise<void> {
  requireHostDisk(ctx)
  if (totalBytes(await workspaceUsage(ctx, w, 0)) < quotaBytes(w)) return
  throw new ApiError(507, "quota_exceeded", "This workspace is over its storage quota. Delete files or clear the cache, then try again.")
}

export async function enforceDisk(ctx: Ctx): Promise<void> {
  const live = ctx.db.all<SessionRow>(`SELECT * FROM sessions WHERE ${NON_TERMINAL_SQL}`).filter((session) => ctx.runtime.sessionVms.has(session.id))
  const shellWorkspaces = [...ctx.runtime.shells.values()].map((shell) => shell.workspaceId)
  const webWorkspaces = [...ctx.runtime.webVms.values()].filter((state) => state.handle).map((state) => state.workspaceId)
  const checkWorkspaces = [...ctx.runtime.checkVms.keys()]
  for (const workspaceId of new Set([...live.map((session) => session.workspace_id), ...shellWorkspaces, ...webWorkspaces, ...checkWorkspaces])) {
    try {
      const w = getWorkspace(ctx, workspaceId)
      if (!w) continue
      const low = hostDiskLow(ctx)
      const over = !low && totalBytes(await workspaceUsage(ctx, w, 0)) >= quotaBytes(w)
      if (!low && !over) continue
      const stopped = stopShells(ctx, (shell) => shell.workspaceId === workspaceId, low ? SAY.hostDiskLow : SAY.overQuota)
      if (ctx.runtime.webVms.get(workspaceId)?.handle)
        void stopWebVm(ctx, workspaceId, low ? "host_disk_low" : "quota_exceeded", { notify: low ? "web_vm_stopped" : "quota_exceeded" })
      destroyCheckVm(ctx, workspaceId, low ? "host_disk_low" : "quota_exceeded")
      ctx.db.tx(() => {
        for (const session of live.filter((s) => s.workspace_id === workspaceId)) {
          if (!failSession(ctx, session.id, low ? "host_disk_low" : "quota_exceeded")) continue
          emit(ctx, low ? "session_failed" : "quota_exceeded", { workspaceId, sessionId: session.id })
        }
        if (over && stopped.length) emit(ctx, "quota_exceeded", { workspaceId, alsoUserIds: stopped.map((shell) => shell.userId) })
      })
    } catch (error) {
      console.error(`hortusd: disk check of workspace ${workspaceId} failed`, error)
    }
  }
}
