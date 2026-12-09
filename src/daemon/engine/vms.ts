import type { ExecMethods, GuestSecrets } from "../../shared/exec.ts"
import type { Ctx } from "../context.ts"
import { admitWorkspaceVm } from "../core/disk.ts"
import { egressFor } from "../core/egress.ts"
import { credentialEnv, type StorageState } from "../core/resources.ts"
import { evictSession, getSession, markWorkspaceMutated } from "../core/sessions.ts"
import { openJson } from "../crypto.ts"
import { json } from "../db/index.ts"
import type { CredentialRow, SessionRow, WorkspaceRow } from "../db/rows.ts"
import type { SessionVm } from "../runtime.ts"
import { hasShell } from "../ssh/shells.ts"
import type { Vm } from "../vm/vm.ts"
import { hideSecretsOf } from "./scrub.ts"

export type ReadyVm = SessionVm & { vm: Vm }

export class SecretSyncFailed extends Error {}
export class BootCancelled extends Error {
  constructor() {
    super("The sandbox was stopped while it was starting. Try again.")
  }
}

const IDLE = ["waiting", "awaiting_approval", "classifier_halted"]
const RESTARTABLE: (keyof ExecMethods)[] = ["read", "grep", "glob", "ls"]
const SYNC_TIMEOUT_MS = 20_000

const isIdle = (ctx: Ctx, sessionId: string) =>
  !ctx.runtime.turns.has(sessionId) &&
  !ctx.runtime.activeSubagents(sessionId) &&
  !ctx.runtime.reportTimers.has(sessionId) &&
  IDLE.includes(getSession(ctx, sessionId)?.status ?? "waiting")

function freeSlot(ctx: Ctx): boolean {
  const { runtime } = ctx
  while (runtime.sessionVms.size >= ctx.config.vm.max_concurrent) {
    const victim = [...runtime.sessionVms.entries()]
      .filter(([id, slot]) => (slot.vm || slot.exited) && isIdle(ctx, id))
      .sort((a, b) => (a[1].lastUsed ?? 0) - (b[1].lastUsed ?? 0))[0]
    if (!victim) return false
    evictSession(ctx, victim[0], { closeMcp: false })
  }
  return true
}

const isStale = (ctx: Ctx, vm: SessionVm, workspaceId: string) =>
  (vm.bootGen ?? 0) < (ctx.runtime.mutationGen.get(workspaceId) ?? 0) || hasShell(ctx, workspaceId)

export function evictStalePlanVm(ctx: Ctx, sessionId: string, workspaceId: string): void {
  const vm = ctx.runtime.sessionVms.get(sessionId)
  if (vm?.kind === "plan" && !ctx.runtime.activeSubagents(sessionId) && isStale(ctx, vm, workspaceId)) evictSession(ctx, sessionId, { closeMcp: false })
}

export async function acquireVm(ctx: Ctx, session: SessionRow, w: WorkspaceRow): Promise<ReadyVm | null> {
  const { runtime } = ctx
  const gen = runtime.mutationGen.get(w.id) ?? 0
  const current = runtime.sessionVms.get(session.id)
  if (current?.vm && current.kind === session.mode && (session.mode === "execution" || !isStale(ctx, current, w.id) || runtime.activeSubagents(session.id)))
    return current as ReadyVm
  if (current?.exited) runtime.sessionVms.delete(session.id)
  else if (current) evictSession(ctx, session.id, { closeMcp: false })
  if (runtime.clearingCache.has(w.id) || !freeSlot(ctx)) return null

  let vm: Vm | undefined
  let destroyed = false
  const slot: SessionVm = {
    kind: session.mode,
    bootGen: gen,
    lastUsed: Date.now(),
    destroy: () => {
      destroyed = true
      vm?.destroy()
    },
  }
  const release = () => runtime.sessionVms.get(session.id) === slot && runtime.evictSessionVm(session.id)
  runtime.sessionVms.set(session.id, slot)
  try {
    await admitWorkspaceVm(ctx, w)
    if (destroyed || runtime.clearingCache.has(w.id)) throw new BootCancelled()
    if (session.mode === "execution") markWorkspaceMutated(ctx, w.id)
    vm = await ctx.bootVm({
      kind: session.mode,
      share: w.fs_path,
      egress: session.mode === "execution" ? egressFor(ctx, { allow: "workspace", workspaceId: w.id }) : undefined,
    })
  } catch (error) {
    release()
    throw error
  }
  if (destroyed) {
    vm.destroy()
    throw new BootCancelled()
  }
  slot.vm = vm
  void vm.exited.then(() => {
    if (runtime.sessionVms.get(session.id) !== slot || !(runtime.turns.has(session.id) || runtime.activeSubagents(session.id))) return void release()
    slot.vm = undefined
    slot.exited = true
  })
  return slot as ReadyVm
}

function secretState(ctx: Ctx, session: SessionRow): { signature: string; secrets: GuestSecrets; ids: string[] } {
  const secrets: GuestSecrets = { env: {}, storage: {} }
  const ids: string[] = []
  const stamps: string[] = []
  for (const id of json<string[]>(session.approved_credential_ids).toSorted()) {
    const row = ctx.db.get<CredentialRow>("SELECT * FROM credentials WHERE id = ?", id)
    if (!row) continue
    stamps.push(`${row.id}@${row.updated}`)
    ids.push(row.id)
    if (row.kind === "env") secrets.env[row.id] = credentialEnv(ctx, row).map(({ key, value }) => ({ key, value }))
    else secrets.storage[row.id] = openJson<StorageState>(ctx.key, row.encrypted_blob)
  }
  return { signature: stamps.join(","), secrets, ids }
}

async function syncSecrets(ctx: Ctx, sessionId: string, slot: ReadyVm): Promise<void> {
  const session = getSession(ctx, sessionId)
  if (!session || session.mode !== "execution") return
  const state = secretState(ctx, session)
  if (slot.secrets === state.signature) return
  hideSecretsOf(ctx, sessionId, state.ids)
  try {
    await slot.vm.exec.call("secrets", state.secrets, AbortSignal.timeout(SYNC_TIMEOUT_MS))
  } catch (error) {
    throw new SecretSyncFailed((error as Error).message)
  }
  slot.secrets = state.signature
}

export type Guest = <M extends keyof ExecMethods>(method: M, params: ExecMethods[M]["params"]) => Promise<ExecMethods[M]["result"]>

export function guestFor(ctx: Ctx, sessionId: string, w: WorkspaceRow, first: ReadyVm | null, signal: AbortSignal): Guest {
  let slot = first
  return async (method, params) => {
    const call = async () => {
      if (!slot || ctx.runtime.sessionVms.get(sessionId) !== slot || slot.exited) {
        const session = getSession(ctx, sessionId)
        const fresh = session && (await acquireVm(ctx, session, w))
        if (!fresh) throw new Error("The sandbox is not available right now.")
        slot = fresh
      }
      await syncSecrets(ctx, sessionId, slot)
      slot.lastUsed = Date.now()
      return slot.vm.exec.call(method, params, signal)
    }
    try {
      return await call()
    } catch (error) {
      const session = getSession(ctx, sessionId)
      if (session?.mode !== "plan" || signal.aborted || !RESTARTABLE.includes(method) || !/\b(ESTALE|EIO)\b/.test((error as Error).message)) throw error
      evictSession(ctx, sessionId, { closeMcp: false })
      return call()
    } finally {
      if (slot) slot.lastUsed = Date.now()
    }
  }
}

export function sweepIdleVms(ctx: Ctx): void {
  const cutoff = Date.now() - ctx.config.vm.idle_timeout_min * 60_000
  for (const [sessionId, slot] of [...ctx.runtime.sessionVms.entries()]) {
    if (slot.vm && (slot.lastUsed ?? 0) < cutoff && isIdle(ctx, sessionId)) evictSession(ctx, sessionId, { closeMcp: false })
  }
}
