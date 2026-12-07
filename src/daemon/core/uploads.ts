import { closeSync, constants, openSync, writeSync } from "node:fs"
import { join } from "node:path"

import { looksBinary } from "../../shared/exec.ts"
import type { Ctx } from "../context.ts"
import { newId, nowIso, sha256hex } from "../crypto.ts"
import type { UserRow, WorkspaceRow } from "../db/rows.ts"
import { ApiError, invalid, notFound } from "../errors.ts"
import { childPath, now, openDir, removeEntry } from "../fs-safe.ts"
import { accessibleWorkspace, getWorkspace } from "./acl.ts"
import { hostDiskError, quotaBytes, requireHostDisk, totalBytes, workspaceUsage } from "./disk.ts"
import { deterministicPi, piScan } from "./pi.ts"
import { visionImage } from "./vision.ts"

export type UploadRow = {
  id: string
  workspace_id: string
  uploaded_by_user_id: string | null
  filename: string
  stored_name: string
  mime_type: string
  size_bytes: number
  sha256: string
  pi_flagged: number
  vision_type: string | null
  created: string
}

const STORED_NAME_BYTES = 150
const UPLOAD_SCAN_BYTES = 64 * 1024

const baseName = (name: string) => [...(name.split(/[\\/]/).pop() ?? "").trim()].slice(0, 255).join("") || "file"

function lastBytes(text: string, maxBytes: number): string {
  const chars = [...text]
  let start = chars.length
  for (let bytes = 0; start > 0 && (bytes += Buffer.byteLength(chars[start - 1]!)) <= maxBytes; start--);
  return chars.slice(start).join("")
}

export function sanitizeFilename(name: string): string {
  const clean = baseName(name)
    .normalize("NFKC")
    .replace(/[^\p{L}\p{N}._-]+/gu, "_")
    .replace(/^[._]+/, "")
  return lastBytes(clean, STORED_NAME_BYTES) || "file"
}

export function extractableText(data: Buffer): string | null {
  if (looksBinary(data)) return null
  const head = data.subarray(0, UPLOAD_SCAN_BYTES)
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(head, { stream: true })
  } catch {
    return head.toString("latin1")
  }
}

export async function createUpload(
  ctx: Ctx,
  actor: UserRow,
  workspaceId: string,
  input: { filename: string; mimeType: string; data: Buffer },
): Promise<string> {
  const w = accessibleWorkspace(ctx, actor, workspaceId)
  const limit = ctx.config.workspaces.max_upload_mb
  if (input.data.length === 0) throw invalid("That file is empty.")
  if (input.data.length > limit * 1024 * 1024) throw new ApiError(413, "upload_too_large", `Files can be up to ${limit} MB.`)
  requireHostDisk(ctx)
  const arriving = ctx.runtime.arrivingUploadBytes
  const others = arriving.get(w.id) ?? 0
  arriving.set(w.id, others + input.data.length)
  try {
    if (totalBytes(await workspaceUsage(ctx, w, 0)) + others + input.data.length > quotaBytes(w)) {
      throw new ApiError(507, "quota_exceeded", "This upload would put the workspace over its storage quota. Delete files or clear the cache first.")
    }
    return await storeUpload(ctx, actor, w, input)
  } finally {
    arriving.set(w.id, arriving.get(w.id)! - input.data.length)
  }
}

async function storeUpload(ctx: Ctx, actor: UserRow, w: WorkspaceRow, input: { filename: string; mimeType: string; data: Buffer }): Promise<string> {
  const filename = baseName(input.filename)
  const text = extractableText(input.data)
  const hidden = text !== null && deterministicPi(input.data.subarray(0, UPLOAD_SCAN_BYTES).toString("utf8"))
  const scan = text === null ? { flagged: false } : hidden ? { flagged: true } : await piScan(ctx, { workspaceId: w.id, source: `upload ${filename}`, text })
  const vision = text === null ? await visionImage(input.data) : null

  const id = newId("upl")
  const storedName = `${id}_${sanitizeFilename(input.filename)}`
  const mimeType = /^[\w.+-]+\/[\w.+-]+$/.test(input.mimeType) ? input.mimeType.toLowerCase() : "application/octet-stream"
  accessibleWorkspace(ctx, actor, w.id)
  const dirFd = openDir(join(w.fs_path, "uploads"))
  try {
    const fd = openSync(childPath(dirFd, storedName), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o644)
    try {
      try {
        for (let offset = 0; offset < input.data.length;) offset += writeSync(fd, input.data, offset)
      } finally {
        closeSync(fd)
      }
      ctx.db.tx(() =>
        ctx.db.run(
          "INSERT INTO workspace_uploads (id, workspace_id, uploaded_by_user_id, filename, stored_name, mime_type, size_bytes, sha256, pi_flagged, vision_type, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          id,
          w.id,
          actor.id,
          filename,
          storedName,
          mimeType,
          input.data.length,
          sha256hex(input.data),
          scan.flagged ? 1 : 0,
          vision?.mimeType ?? null,
          nowIso(),
        ),
      )
    } catch (error) {
      now(removeEntry(dirFd, storedName))
      throw error
    }
  } catch (error) {
    if (["ENOSPC", "EDQUOT"].includes((error as NodeJS.ErrnoException).code ?? "")) throw hostDiskError()
    throw error
  } finally {
    closeSync(dirFd)
  }
  ctx.runtime.usage.delete(w.id)
  return id
}

function uploadOf(ctx: Ctx, actor: UserRow, workspaceId: string, uploadId: string): { row: UploadRow; dir: string } {
  const w = accessibleWorkspace(ctx, actor, workspaceId)
  const row = ctx.db.get<UploadRow>("SELECT * FROM workspace_uploads WHERE id = ? AND workspace_id = ?", uploadId, w.id)
  if (!row) throw notFound("Upload")
  return { row, dir: join(w.fs_path, "uploads") }
}

export function openUpload(ctx: Ctx, actor: UserRow, workspaceId: string, uploadId: string): { fd: number; row: UploadRow } {
  const { row, dir } = uploadOf(ctx, actor, workspaceId, uploadId)
  const dirFd = openDir(dir)
  try {
    return { fd: openSync(childPath(dirFd, row.stored_name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK), row }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") throw notFound("Upload")
    throw error
  } finally {
    closeSync(dirFd)
  }
}

export function deleteUpload(ctx: Ctx, actor: UserRow, workspaceId: string, uploadId: string): void {
  const { row } = uploadOf(ctx, actor, workspaceId, uploadId)
  removeUploads(ctx, workspaceId, [row.id])
}

export function removeUploads(ctx: Ctx, workspaceId: string, ids: string[]): void {
  const w = getWorkspace(ctx, workspaceId)
  if (!w) return
  ctx.db.tx(() => {
    for (const id of ids) {
      const row = ctx.db.get<UploadRow>("SELECT * FROM workspace_uploads WHERE id = ? AND workspace_id = ?", id, workspaceId)
      if (!row) continue
      ctx.db.run("DELETE FROM workspace_uploads WHERE id = ?", row.id)
      ctx.db.after(() => {
        const dirFd = openDir(join(w.fs_path, "uploads"))
        try {
          now(removeEntry(dirFd, row.stored_name))
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
        } finally {
          closeSync(dirFd)
        }
        ctx.runtime.usage.delete(workspaceId)
      })
    }
  })
}
