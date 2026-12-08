import { closeSync, constants, fstatSync, lstatSync, openSync } from "node:fs"
import { join } from "node:path"

import type { FileEntry, FileListing } from "../../shared/model.ts"
import type { Ctx } from "../context.ts"
import type { UserRow } from "../db/rows.ts"
import { whileClearingCache } from "../engine/checkvm.ts"
import { ApiError, conflict, invalid, notFound } from "../errors.ts"
import {
  childPath,
  emptyDir,
  ensureDir,
  MAX_LISTED,
  namesIn,
  O_PATH,
  openBeneath,
  openDir,
  paced,
  present,
  removeEntry,
  storedName,
  validParts,
} from "../fs-safe.ts"
import { SAY, shellsInUse, stopShells } from "../ssh/shells.ts"
import { accessibleWorkspace } from "./acl.ts"
import { markWorkspaceMutated } from "./sessions.ts"
import { CACHE_DIRS } from "./workspaces.ts"

const MISSING = new Set(["ENOENT", "ENOTDIR", "ELOOP", "ENXIO"])

function partsOf(rawPath: string): string[] {
  const parts = validParts(rawPath)
  if (!parts) throw invalid("That path is not valid.")
  if (parts.includes(".git")) throw notFound("File")
  return parts
}

const unreadable = () => new ApiError(403, "unreadable", "This item's file permissions don't let hortus open it. You can still delete it.")

function open(root: string, parts: string[], flags: number): number {
  try {
    return openBeneath(root, parts, flags)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? ""
    if (MISSING.has(code)) throw notFound("File")
    if (code === "EACCES") throw unreadable()
    throw error
  }
}

function hasGit(dirFd: number, name: Buffer): boolean {
  let fd: number
  try {
    fd = openSync(childPath(dirFd, name), O_PATH | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  } catch {
    return false
  }
  try {
    return present(childPath(fd, ".git"))
  } finally {
    closeSync(fd)
  }
}

function list(dirFd: number, path: string): FileListing {
  const entries: FileEntry[] = []
  let truncated = false
  for (const stored of namesIn(dirFd)) {
    const name = stored.toString()
    if (name === ".git") continue
    if (entries.length >= MAX_LISTED) {
      truncated = true
      break
    }
    let stat
    try {
      stat = lstatSync(childPath(dirFd, stored))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EACCES") throw unreadable()
      continue
    }
    const type = stat.isSymbolicLink() ? "symlink" : stat.isDirectory() ? "dir" : stat.isFile() ? "file" : "other"
    const modified = new Date(Number.isNaN(stat.mtime.getTime()) ? 0 : stat.mtime).toISOString()
    entries.push({ name, type, size: type === "file" ? stat.size : 0, modified, hasGit: type === "dir" && hasGit(dirFd, stored) })
  }
  entries.sort((a, b) => Number(b.type === "dir") - Number(a.type === "dir") || (a.name < b.name ? -1 : 1))
  return { path, hasGit: present(childPath(dirFd, ".git")), entries, truncated }
}

export type Opened = { kind: "dir"; listing: FileListing } | { kind: "file"; fd: number; name: string }

export function openWorkspacePath(ctx: Ctx, actor: UserRow, workspaceId: string, rawPath: string): Opened {
  const w = accessibleWorkspace(ctx, actor, workspaceId)
  const parts = partsOf(rawPath)
  const fd = open(join(w.fs_path, "workspace"), parts, constants.O_RDONLY)
  let keep = false
  try {
    const stat = fstatSync(fd)
    if (stat.isDirectory()) return { kind: "dir", listing: list(fd, parts.join("/")) }
    if (!stat.isFile()) throw notFound("File")
    keep = true
    return { kind: "file", fd, name: parts.at(-1)! }
  } finally {
    if (!keep) closeSync(fd)
  }
}

export async function deleteWorkspacePath(ctx: Ctx, actor: UserRow, workspaceId: string, rawPath: string): Promise<void> {
  const w = accessibleWorkspace(ctx, actor, workspaceId)
  const parts = partsOf(rawPath)
  const shown = parts.pop()
  if (shown === undefined) throw invalid("The workspace root can't be deleted.")
  const dirFd = open(join(w.fs_path, "workspace"), parts, constants.O_RDONLY | constants.O_DIRECTORY)
  try {
    const name = storedName(dirFd, shown)
    if (!present(childPath(dirFd, name))) throw notFound("File")
    markWorkspaceMutated(ctx, w.id)
    try {
      await paced(removeEntry(dirFd, name))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOTEMPTY") throw conflict("Something is still writing to that folder. Try again in a moment.")
      throw error
    } finally {
      ctx.runtime.bumpMutation(w.id)
      ctx.runtime.usage.delete(w.id)
      ctx.runtime.broadcast("changed", {})
    }
  } finally {
    closeSync(dirFd)
  }
}

export async function clearCache(ctx: Ctx, actor: UserRow, workspaceId: string): Promise<void> {
  const w = accessibleWorkspace(ctx, actor, workspaceId)
  if (ctx.db.get("SELECT 1 FROM sessions WHERE workspace_id = ? AND status = 'running'", w.id)) {
    throw conflict("A session is running in this workspace. Wait for it to finish or stop it, then clear the cache.")
  }
  const connected = shellsInUse(ctx, w.id)
  if (connected.length) {
    throw conflict(
      connected.every((shell) => shell.userId === actor.id)
        ? "You're connected to this workspace over SSH. Disconnect, then clear the cache."
        : "Another member is connected to this workspace over SSH. Ask them to disconnect, then clear the cache.",
    )
  }
  await whileClearingCache(ctx, w.id, async () => {
    stopShells(ctx, (shell) => shell.workspaceId === w.id, SAY.stopped)
    markWorkspaceMutated(ctx, w.id, { evictExecution: true })
    const rootFd = openDir(w.fs_path)
    let cacheFd: number | undefined
    let problem: unknown
    try {
      cacheFd = ensureDir(rootFd, "cache")
      await paced(emptyDir(cacheFd))
    } catch (error) {
      problem = (error as NodeJS.ErrnoException).code === "ENOTEMPTY" ? conflict("Something is still writing to the cache. Try again in a moment.") : error
    }
    try {
      if (cacheFd !== undefined) for (const dir of CACHE_DIRS) closeSync(ensureDir(cacheFd, dir))
    } catch (error) {
      problem ??= error
    } finally {
      if (cacheFd !== undefined) closeSync(cacheFd)
      closeSync(rootFd)
      ctx.runtime.usage.delete(w.id)
      ctx.runtime.broadcast("changed", {})
    }
    if (problem) throw problem
  })
}
