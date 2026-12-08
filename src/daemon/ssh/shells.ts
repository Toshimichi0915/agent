import { existsSync, mkdirSync, readdirSync, renameSync } from "node:fs"
import { join } from "node:path"

import type { ShellSandbox } from "../../shared/model.ts"
import type { Ctx } from "../context.ts"
import { accessibleWorkspace, getUser, getWorkspace, isMember, isSysAdmin, isWorkspaceAdmin, memberIds } from "../core/acl.ts"
import { quotaBytes, totalBytes, workspaceUsage } from "../core/disk.ts"
import { egressFor } from "../core/egress.ts"
import { markWorkspaceMutated } from "../core/sessions.ts"
import { randomToken } from "../crypto.ts"
import type { UserRow, WorkspaceRow } from "../db/rows.ts"
import { ApiError, forbidden, notFound } from "../errors.ts"
import { paced, removeTree } from "../fs-safe.ts"
import type { Stream } from "../runtime.ts"
import { hostDiskLow, type Vm } from "../vm/vm.ts"
import { ShellMux, type MuxChannel } from "./mux.ts"

export const MAX_CONNECTIONS = 16
const HOMES = ".shell_homes"
const TRASH = ".deleted-"

export const SAY = {
  noAccess:
    "Workspace not found or you do not have access. Use the workspace ID as the SSH username (shown on the workspace's SSH & SFTP page in the Console).",
  sshOff: "SSH is turned off for this workspace. A Workspace Admin can turn it on in the workspace settings.",
  overQuota: "This workspace is over its storage quota. In the Console, delete files, clear the cache or reset SSH home folders, then connect again.",
  hostDiskLow: "The hortus server is low on disk space. Ask a System Admin to free some up, then connect again.",
  clearingCache: "The cache of this workspace is being cleared. Connect again in a moment.",
  keyDeleted:
    "Your SSH sandbox was stopped because an SSH key used with it was deleted. Connect again with a key listed in the Console under Settings → SSH keys.",
  removed: "You were removed from this workspace, so your SSH sandbox was stopped. Ask a Workspace Admin if you still need access.",
  disabled: "Your hortus account was disabled. Ask a System Admin if you think this is a mistake.",
  homeReset: "Your SSH home folder for this workspace was reset. Connect again to start fresh.",
  disconnected: "Your SSH sandbox was stopped from the Console. Connect again to start a new one.",
  stopped: "Your SSH sandbox stopped. Connect again to start a new one.",
  workspaceDeleted: "This workspace was deleted, together with its files and SSH home folders.",
  tooMany: `You already have ${MAX_CONNECTIONS} SSH connections open to this workspace. Close one and try again.`,
  shuttingDown: "The hortus server is shutting down. Connect again in a few minutes.",
}

export class ShellRefused extends Error {}

export type ShellConn = {
  id: number
  userId: string
  workspaceId: string
  keyId: string
  keyName: string
  address: string
  since: number
  agent: boolean
  shell?: Shell
  disconnect(message: string): void
  openAgent(channel: MuxChannel): Promise<boolean>
}

export type Shell = {
  workspaceId: string
  userId: string
  vm: Vm | null
  mux: ShellMux | null
  starting: Promise<void> | null
  holdsSlot: boolean
  gone: boolean
  conns: Map<number, ShellConn>
  keyIds: Set<string>
  idleSince: number | null
  idleTimer: NodeJS.Timeout | null
}

const shellKey = (workspaceId: string, userId: string) => `${workspaceId}/${userId}`
const homesRoot = (ctx: Ctx) => join(ctx.workspacesRoot(), HOMES)
export const workspaceHomes = (ctx: Ctx, workspaceId: string) => join(homesRoot(ctx), workspaceId)

export function shellAccess(ctx: Ctx, workspaceId: string, userId: string, keyId?: string): string | null {
  const user = getUser(ctx, userId)
  const w = getWorkspace(ctx, workspaceId)
  if (!user || user.disabled || !w || !isMember(ctx, userId, w)) return user?.disabled ? SAY.disabled : SAY.noAccess
  if (!w.ssh_enabled) return SAY.sshOff
  if (keyId && !ctx.db.get("SELECT 1 FROM user_ssh_keys WHERE id = ?", keyId)) return SAY.keyDeleted
  return null
}

export async function connectShell(ctx: Ctx, conn: ShellConn): Promise<Shell> {
  const refused = shellAccess(ctx, conn.workspaceId, conn.userId)
  if (refused) throw new ShellRefused(refused)
  if (hostDiskLow(ctx)) throw new ShellRefused(SAY.hostDiskLow)
  if (ctx.runtime.clearingCache.has(conn.workspaceId)) throw new ShellRefused(SAY.clearingCache)
  const { shells } = ctx.runtime
  const key = shellKey(conn.workspaceId, conn.userId)
  let shell = shells.get(key)
  if (!shell) {
    shell = {
      workspaceId: conn.workspaceId,
      userId: conn.userId,
      vm: null,
      mux: null,
      starting: null,
      holdsSlot: false,
      gone: false,
      conns: new Map(),
      keyIds: new Set(),
      idleSince: null,
      idleTimer: null,
    }
    shells.set(key, shell)
  }
  if (shell.conns.size >= MAX_CONNECTIONS) throw new ShellRefused(SAY.tooMany)
  const waking = !shell.starting && shell.conns.size === 0
  shell.conns.set(conn.id, conn)
  shell.keyIds.add(conn.keyId)
  conn.shell = shell
  if (shell.idleTimer) clearTimeout(shell.idleTimer)
  shell.idleTimer = null
  shell.idleSince = null
  if (waking) {
    const started = start(ctx, shell, conn.keyId)
    shell.starting = started
    void started.finally(() => shell.starting === started && (shell.starting = null)).catch(() => {})
  }
  changed(ctx, shell)
  try {
    await shell.starting
    if (shell.gone || !shell.mux || shell.conns.get(conn.id) !== conn) throw new ShellRefused(SAY.stopped)
  } catch (error) {
    disconnected(ctx, conn)
    throw error
  }
  return shell
}

async function start(ctx: Ctx, shell: Shell, keyId: string): Promise<void> {
  try {
    const w = getWorkspace(ctx, shell.workspaceId)
    if (!w) throw new ShellRefused(SAY.noAccess)
    if (totalBytes(await workspaceUsage(ctx, w, 0)) >= quotaBytes(w)) throw new ShellRefused(SAY.overQuota)
    if (ctx.runtime.clearingCache.has(w.id)) throw new ShellRefused(SAY.clearingCache)
    if (shell.vm) return
    if (shell.gone) throw new ShellRefused(SAY.stopped)
    claimSlot(ctx, shell)
    markWorkspaceMutated(ctx, w.id)
    const home = join(workspaceHomes(ctx, w.id), shell.userId)
    mkdirSync(home, { recursive: true, mode: 0o700 })
    let vm: Vm
    try {
      vm = await ctx.bootVm({ kind: "shell", share: w.fs_path, home, egress: egressFor(ctx, { allow: "shell", workspaceId: w.id }) })
    } catch (error) {
      const detail = error instanceof ApiError ? ` ${error.message}` : ""
      throw new ShellRefused(`Your SSH sandbox could not start.${detail} If this keeps happening, ask a System Admin to check the hortusd log.`)
    }
    const refused = shell.gone ? SAY.stopped : shellAccess(ctx, shell.workspaceId, shell.userId, keyId)
    if (refused || shell.conns.size === 0) {
      vm.destroy()
      if (refused) throw new ShellRefused(refused === SAY.noAccess ? SAY.removed : refused)
      return
    }
    shell.vm = vm
    shell.mux = new ShellMux(vm.ssh!, (reason) => {
      console.error(`hortusd: shell sandbox ${vm.id} broke the SSH channel protocol (${reason}); stopping it`)
      vm.destroy()
    })
    shell.mux.onAgent = (connId, channel) => shell.conns.get(connId)?.openAgent(channel) ?? Promise.resolve(false)
    void vm.exited.then(() => stopShell(ctx, shell, SAY.stopped))
    changed(ctx, shell)
  } finally {
    if (!shell.vm) {
      releaseSlot(ctx, shell)
      forget(ctx, shell)
    }
  }
}

function claimSlot(ctx: Ctx, shell: Shell): void {
  const { runtime } = ctx
  while (runtime.shellSlots >= ctx.config.vm.max_shell) {
    const idle = [...runtime.shells.values()]
      .filter((s) => s.vm && s.conns.size === 0 && !s.starting)
      .sort((a, b) => (a.idleSince ?? 0) - (b.idleSince ?? 0))[0]
    if (!idle) throw new ShellRefused(`All ${ctx.config.vm.max_shell} SSH sandboxes on this server are in use. Try again in a few minutes.`)
    stopShell(ctx, idle, SAY.stopped)
  }
  runtime.shellSlots++
  shell.holdsSlot = true
}

function releaseSlot(ctx: Ctx, shell: Shell): void {
  if (!shell.holdsSlot) return
  shell.holdsSlot = false
  ctx.runtime.shellSlots--
}

function forget(ctx: Ctx, shell: Shell): void {
  shell.gone = true
  const key = shellKey(shell.workspaceId, shell.userId)
  if (ctx.runtime.shells.get(key) === shell) ctx.runtime.shells.delete(key)
  changed(ctx, shell)
}

export function disconnected(ctx: Ctx, conn: ShellConn): void {
  const shell = conn.shell
  if (!shell || shell.conns.get(conn.id) !== conn) return
  shell.conns.delete(conn.id)
  shell.mux?.connectionClosed(conn.id)
  if (shell.conns.size === 0 && !shell.gone) {
    if (shell.vm) {
      shell.idleSince = Date.now()
      markWorkspaceMutated(ctx, shell.workspaceId)
      shell.idleTimer = setTimeout(() => stopShell(ctx, shell, SAY.stopped), ctx.config.vm.shell_idle_timeout_min * 60_000)
      shell.idleTimer.unref()
    } else if (!shell.starting) {
      forget(ctx, shell)
    }
  }
  changed(ctx, shell)
}

export function stopShell(ctx: Ctx, shell: Shell, message: string): void {
  if (shell.gone) return
  const conns = [...shell.conns.values()]
  shell.conns.clear()
  if (shell.idleTimer) clearTimeout(shell.idleTimer)
  shell.mux?.shutdown()
  for (const conn of conns) conn.disconnect(message)
  if (shell.vm) {
    shell.vm.destroy()
    releaseSlot(ctx, shell)
  }
  forget(ctx, shell)
  markWorkspaceMutated(ctx, shell.workspaceId)
}

export function stopShells(ctx: Ctx, match: (shell: Shell) => boolean, message: string): Shell[] {
  const stopped = [...ctx.runtime.shells.values()].filter(match)
  for (const shell of stopped) stopShell(ctx, shell, message)
  return stopped
}

export const hasShell = (ctx: Ctx, workspaceId: string) => [...ctx.runtime.shells.values()].some((shell) => shell.workspaceId === workspaceId)
const isBusy = (shell: Shell) => shell.conns.size > 0 || !!shell.starting

export function shellsInUse(ctx: Ctx, workspaceId: string): Shell[] {
  return [...ctx.runtime.shells.values()].filter((shell) => shell.workspaceId === workspaceId && isBusy(shell))
}

function canSee(ctx: Ctx, viewerId: string, shell: Shell): boolean {
  if (viewerId === shell.userId) return true
  const viewer = getUser(ctx, viewerId)
  if (!viewer || viewer.disabled) return false
  if (isSysAdmin(viewer)) return true
  const w = getWorkspace(ctx, shell.workspaceId)
  return !!w && isWorkspaceAdmin(ctx, viewerId, w)
}

function changed(ctx: Ctx, shell: Shell): void {
  ctx.runtime.broadcast("changed", {}, (stream: Stream) => canSee(ctx, stream.userId, shell))
}

export function shellViews(ctx: Ctx, viewer: UserRow): ShellSandbox[] {
  const idleMs = ctx.config.vm.shell_idle_timeout_min * 60_000
  return [...ctx.runtime.shells.values()]
    .filter((shell) => canSee(ctx, viewer.id, shell))
    .map((shell) => ({
      workspaceId: shell.workspaceId,
      userId: shell.userId,
      state: shell.conns.size === 0 && shell.vm ? "idle" : shell.vm ? "connected" : "starting",
      keyIds: [...shell.keyIds],
      connections: [...shell.conns.values()].map((conn) => ({
        id: conn.id,
        keyName: conn.keyName,
        address: conn.address,
        since: new Date(conn.since).toISOString(),
      })),
      stopsAt: shell.idleSince ? new Date(shell.idleSince + idleMs).toISOString() : null,
    }))
}

export function stopShellFromConsole(ctx: Ctx, actor: UserRow, workspaceId: string, userId: string): void {
  const live = getUser(ctx, actor.id)
  const w = getWorkspace(ctx, workspaceId)
  if (!live || live.disabled || !w || (!isMember(ctx, live.id, w) && !isSysAdmin(live))) throw notFound("Workspace")
  if (userId !== live.id && !isSysAdmin(live) && !isWorkspaceAdmin(ctx, live.id, w))
    throw forbidden("Only a Workspace Admin can stop another member's SSH sandbox.")
  const shell = ctx.runtime.shells.get(shellKey(workspaceId, userId))
  if (shell) stopShell(ctx, shell, SAY.disconnected)
}

async function trashEntry(dir: string, name: string): Promise<void> {
  const path = join(dir, name)
  if (!existsSync(path)) return
  const trash = join(dir, `${TRASH}${name}-${randomToken(6)}`)
  renameSync(path, trash)
  await paced(removeTree(trash)).catch((error: Error) => console.error(`hortusd: could not finish removing ${trash}: ${error.message}`))
}

export async function resetShellHome(ctx: Ctx, actor: UserRow, workspaceId: string, input: { userId?: string; disconnect: boolean }): Promise<void> {
  const w = accessibleWorkspace(ctx, actor, workspaceId)
  const target = input.userId ?? actor.id
  if (target !== actor.id && !isWorkspaceAdmin(ctx, actor.id, w)) throw forbidden("Only a Workspace Admin can reset another member's SSH home folder.")
  if (!memberIds(ctx, w).includes(target)) throw notFound("Member")
  const shell = ctx.runtime.shells.get(shellKey(w.id, target))
  if (shell && isBusy(shell) && !input.disconnect) {
    const who = target === actor.id ? "You have" : "This member has"
    throw new ApiError(
      409,
      "shell_connected",
      `${who} just connected to this workspace over SSH. Reset again to close the connection and reset the home folder.`,
    )
  }
  if (shell) stopShell(ctx, shell, SAY.homeReset)
  void trashEntry(workspaceHomes(ctx, w.id), target)
  ctx.runtime.usage.delete(w.id)
  ctx.runtime.broadcast("changed", {})
}

export function removeHomes(ctx: Ctx, workspaceId: string, userId?: string): Promise<void> {
  return userId ? trashEntry(workspaceHomes(ctx, workspaceId), userId) : trashEntry(homesRoot(ctx), workspaceId)
}

export async function sweepShellHomes(ctx: Ctx): Promise<void> {
  const root = homesRoot(ctx)
  if (!existsSync(root)) return
  const work: Promise<void>[] = []
  for (const workspaceId of readdirSync(root)) {
    if (workspaceId.startsWith(TRASH)) {
      work.push(paced(removeTree(join(root, workspaceId))))
      continue
    }
    const w = ctx.db.get<WorkspaceRow>("SELECT * FROM workspaces WHERE id = ?", workspaceId)
    if (!w) {
      work.push(trashEntry(root, workspaceId))
      continue
    }
    const members = new Set(memberIds(ctx, w))
    for (const name of readdirSync(join(root, workspaceId))) {
      if (name.startsWith(TRASH)) work.push(paced(removeTree(join(root, workspaceId, name))))
      else if (!members.has(name)) work.push(trashEntry(join(root, workspaceId), name))
    }
  }
  await Promise.all(work)
}

export async function homeUsage(ctx: Ctx, workspaceId: string, measure: (path: string) => Promise<number>): Promise<Record<string, number>> {
  const dir = workspaceHomes(ctx, workspaceId)
  if (!existsSync(dir)) return {}
  const names = readdirSync(dir).filter((name) => !name.startsWith(TRASH))
  const sizes = await Promise.all(names.map((name) => measure(join(dir, name))))
  return Object.fromEntries(names.map((name, i) => [name, sizes[i]!]))
}

export function stopAllShells(ctx: Ctx): void {
  stopShells(ctx, () => true, SAY.shuttingDown)
}
