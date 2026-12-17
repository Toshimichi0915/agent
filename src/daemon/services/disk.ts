import { closeSync, existsSync, ftruncateSync, lstatSync, mkdirSync, openSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import type { Ctx } from "../context.ts"
import { newId } from "../crypto.ts"
import type { WorkspaceRow } from "../db/rows.ts"

const MB = 1024 * 1024
const TRASH = ".deleted-"

const disksRoot = (ctx: Ctx) => join(ctx.workspacesRoot(), ".service_disks")
const diskFile = (ctx: Ctx, workspaceId: string) => join(disksRoot(ctx), workspaceId, "services.ext4")
const formattingMark = (ctx: Ctx, workspaceId: string) => join(disksRoot(ctx), workspaceId, ".formatting")

export const hasDisk = (ctx: Ctx, workspaceId: string) => existsSync(diskFile(ctx, workspaceId)) && !existsSync(formattingMark(ctx, workspaceId))

export function prepareDisk(ctx: Ctx, w: WorkspaceRow): { file: string; format: boolean } {
  const file = diskFile(ctx, w.id)
  const format = !hasDisk(ctx, w.id)
  if (format) {
    mkdirSync(join(disksRoot(ctx), w.id), { recursive: true, mode: 0o700 })
    writeFileSync(formattingMark(ctx, w.id), "", { mode: 0o600 })
    rmSync(file, { force: true })
  }
  const size = Math.max(ctx.config.vm.service_disk_mb, w.quota_mb) * MB
  const fd = openSync(file, "a", 0o600)
  try {
    if (lstatSync(file).size < size) ftruncateSync(fd, size)
  } finally {
    closeSync(fd)
  }
  return { file, format }
}

export const diskFormatted = (ctx: Ctx, workspaceId: string) => rmSync(formattingMark(ctx, workspaceId), { force: true })

export function discardDisk(ctx: Ctx, workspaceId: string): void {
  const dir = join(disksRoot(ctx), workspaceId)
  if (!existsSync(dir)) return
  const trash = join(disksRoot(ctx), `${TRASH}${newId("d")}`)
  renameSync(dir, trash)
  rmSync(trash, { recursive: true, force: true })
}

export function diskBytes(ctx: Ctx, workspaceId: string): number {
  return (lstatSync(diskFile(ctx, workspaceId), { throwIfNoEntry: false })?.blocks ?? 0) * 512
}

export function sweepDisks(ctx: Ctx): void {
  if (!existsSync(disksRoot(ctx))) return
  for (const name of readdirSync(disksRoot(ctx))) {
    if (!name.startsWith(TRASH) && ctx.db.get("SELECT 1 FROM workspaces WHERE id = ?", name)) continue
    rmSync(join(disksRoot(ctx), name), { recursive: true, force: true })
  }
}

export const deletedVolumeIds = (ctx: Ctx, workspaceId: string) =>
  ctx.db.all<{ id: string }>("SELECT id FROM workspace_volumes WHERE workspace_id = ? AND status = 'deleting'", workspaceId).map((row) => row.id)

export function forgetVolumes(ctx: Ctx, ids: string[]): void {
  ctx.db.tx(() => ids.forEach((id) => ctx.db.run("DELETE FROM workspace_volumes WHERE id = ?", id)))
}

export function diskUnused(ctx: Ctx, workspaceId: string): boolean {
  return !ctx.db.get(
    "SELECT 1 FROM workspace_volumes WHERE workspace_id = ? AND status = 'active' UNION ALL SELECT 1 FROM workspace_services WHERE workspace_id = ? AND enabled = 1",
    workspaceId,
    workspaceId,
  )
}

export function dropUnusedDisks(ctx: Ctx): void {
  for (const { id } of ctx.db.all<{ id: string }>("SELECT DISTINCT workspace_id AS id FROM workspace_volumes WHERE status = 'deleting'")) {
    if (hasDisk(ctx, id)) discardIfUnused(ctx, id)
    else discardWithVolumes(ctx, id)
  }
}

export function discardWithVolumes(ctx: Ctx, workspaceId: string): void {
  discardDisk(ctx, workspaceId)
  ctx.db.tx(() => {
    ctx.db.run("DELETE FROM workspace_volumes WHERE workspace_id = ? AND status = 'deleting'", workspaceId)
    ctx.db.run("UPDATE workspace_services SET resolved_digest = NULL WHERE workspace_id = ?", workspaceId)
  })
}

export function discardIfUnused(ctx: Ctx, workspaceId: string): void {
  if (ctx.runtime.serviceVms.get(workspaceId)?.handle || !deletedVolumeIds(ctx, workspaceId).length) return
  if (diskUnused(ctx, workspaceId)) discardWithVolumes(ctx, workspaceId)
}
