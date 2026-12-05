import { storageState as storageStateSchema } from "../../shared/api.ts"
import { TOO_MUCH_SITE_DATA } from "../../shared/exec.ts"
import type { Confidentiality, LoginVmPreview, Principal, Scope } from "../../shared/model.ts"
import type { Ctx } from "../context.ts"
import { newId, randomToken } from "../crypto.ts"
import type { CredentialRow, UserRow } from "../db/rows.ts"
import { ApiError, conflict, forbidden, notFound } from "../errors.ts"
import type { LoginVm } from "../runtime.ts"
import { aclPrincipals, canUseScope, canWriteScoped, getUser, getWorkspace, isMember, isSysAdmin, requireActive, scopeOk, scopeTargetExists } from "./acl.ts"
import { requireHostDisk } from "./disk.ts"
import { egressFor } from "./egress.ts"
import { createCredential, filterStorageState, minimalState, normalizeDomains, refreshStorageState, storageSummary, type StorageState } from "./resources.ts"

export type LoginVmTarget = { targetScope: Scope; targetCredentialId: string | null; workspaceId: string | null }
export type LoginVmBoot = (id: string) => Pick<LoginVm, "destroy"> & { guest?: LoginVm["guest"] }

export const LOGIN_VM_LIFETIME_MS = 15 * 60_000
export const TICKET_TTL_MS = 30_000
const GUEST_TIMEOUT_MS = 60_000

export function authorizeLoginVm(ctx: Ctx, actor: UserRow, target: LoginVmTarget): void {
  const live = requireActive(ctx, actor.id)
  if (!scopeTargetExists(ctx, target.targetScope) || !canUseScope(ctx, live, target.targetScope)) {
    throw forbidden("You can't capture sign-ins for that owner.")
  }
  if (target.targetCredentialId) {
    const row = ctx.db.get<CredentialRow>("SELECT * FROM credentials WHERE id = ?", target.targetCredentialId)
    if (!row || row.scope !== target.targetScope) throw notFound("Credential")
    if (row.kind !== "storage_state") throw conflict("That credential holds environment values, not a browser sign-in, so it can't be refreshed in a browser.")
    const state = { scope: row.scope as Scope, confidentiality: row.confidentiality, acl: aclPrincipals(ctx, "credential", row.id) }
    if (!canWriteScoped(ctx, live, state)) throw forbidden("You can't refresh that credential.")
  }
  if (target.workspaceId) {
    const w = getWorkspace(ctx, target.workspaceId)
    if (!w || !(isSysAdmin(live) || isMember(ctx, live.id, w))) throw notFound("Workspace")
    if (!scopeOk(w, target.targetScope)) throw forbidden("That workspace's network can only be used for its own credentials.")
  }
}

export function enforceLoginVms(ctx: Ctx): void {
  const revoked = [...ctx.runtime.loginVms.values()].filter((vm) => {
    try {
      const starter = getUser(ctx, vm.startedByUserId)
      if (!starter) return true
      authorizeLoginVm(ctx, starter, vm)
      return false
    } catch {
      return true
    }
  })
  if (revoked.length) ctx.db.after(() => ctx.runtime.destroyLoginVms((vm) => revoked.includes(vm)))
}

export function bootLoginVm(ctx: Ctx, target: LoginVmTarget, startUrl?: string): ReturnType<LoginVmBoot> {
  let destroyed = false
  let vm: Awaited<ReturnType<Ctx["bootVm"]>> | undefined
  const boot = async () => {
    vm = await ctx.bootVm({
      kind: "login",
      egress: egressFor(ctx, target.workspaceId ? { allow: "workspace", workspaceId: target.workspaceId } : { allow: "global" }),
    })
    if (destroyed) {
      vm.destroy()
      throw new ApiError(409, "conflict", "The sign-in browser was closed while it was starting.")
    }
    try {
      await vm.exec.call("login_start", { url: startUrl }, AbortSignal.timeout(GUEST_TIMEOUT_MS))
    } catch (error) {
      console.error(`hortusd: the sign-in browser in VM ${vm.id} did not start: ${(error as Error).message}`)
      throw new ApiError(503, "vm_boot_failed", "The sign-in browser could not start. Try again.")
    }
    return vm
  }
  return {
    guest: boot(),
    destroy: () => {
      destroyed = true
      vm?.destroy()
    },
  }
}

export function startLoginVm(ctx: Ctx, actor: UserRow, target: LoginVmTarget, boot: LoginVmBoot = () => bootLoginVm(ctx, target)): LoginVm {
  authorizeLoginVm(ctx, actor, target)
  const { loginVms, loginBoots } = ctx.runtime
  const others = [...loginVms.values()].filter((vm) => vm.startedByUserId !== actor.id).map((vm) => vm.id)
  if (new Set([...others, ...loginBoots.keys()]).size >= ctx.config.vm.max_login) {
    const own = [...loginBoots.values()].includes(actor.id)
    throw conflict(
      own
        ? "Your previous sign-in browser is still starting or closing. Try again in a few seconds."
        : "All sign-in browsers are in use. Try again in a few minutes.",
    )
  }
  requireHostDisk(ctx)
  ctx.runtime.destroyLoginVms((vm) => vm.startedByUserId === actor.id)
  const id = newId("login")
  const destroy = () => ctx.runtime.destroyLoginVms((vm) => vm.id === id)
  const timer = setTimeout(destroy, LOGIN_VM_LIFETIME_MS).unref()
  const booted = boot(id)
  const vm: LoginVm = {
    id,
    startedByUserId: actor.id,
    targetScope: target.targetScope,
    targetCredentialId: target.targetCredentialId,
    workspaceId: target.workspaceId,
    expiresAt: Date.now() + LOGIN_VM_LIFETIME_MS,
    guest: booted.guest ?? null,
    ticket: null,
    viewer: null,
    destroy: () => {
      clearTimeout(timer)
      booted.destroy()
    },
  }
  loginVms.set(id, vm)
  if (vm.guest) {
    loginBoots.set(id, actor.id)
    const settled = () => void loginBoots.delete(id)
    vm.guest.then(settled, settled)
  }
  void vm.guest
    ?.then(
      (guest) => guest.exited,
      () => {},
    )
    .then(destroy)
  ctx.runtime.broadcast("changed", {}, (stream) => stream.userId === actor.id)
  return vm
}

function ownLoginVm(ctx: Ctx, actor: UserRow, id: string): LoginVm {
  const vm = ctx.runtime.loginVms.get(id)
  if (!vm || vm.startedByUserId !== actor.id) throw notFound("Sign-in browser")
  return vm
}

export function closeLoginVm(ctx: Ctx, actor: UserRow, id: string): void {
  const vm = ownLoginVm(ctx, actor, id)
  ctx.runtime.destroyLoginVms((candidate) => candidate === vm)
}

export function issueLoginVmTicket(ctx: Ctx, actor: UserRow, id: string, sessionHash: string): string {
  const vm = ownLoginVm(ctx, actor, id)
  vm.ticket = { value: randomToken(), sessionHash, expires: Date.now() + TICKET_TTL_MS }
  return vm.ticket.value
}

export function redeemLoginVmTicket(vm: LoginVm, offered: string[], sessionHash: string): boolean {
  const ticket = vm.ticket
  if (!ticket || !offered.includes(ticket.value)) return false
  vm.ticket = null
  return ticket.sessionHash === sessionHash && ticket.expires > Date.now()
}

async function capturedState(ctx: Ctx, actor: UserRow, id: string): Promise<StorageState> {
  const vm = ownLoginVm(ctx, actor, id)
  try {
    return storageStateSchema.parse(await (await vm.guest)?.exec.call("storage_state", {}, AbortSignal.timeout(GUEST_TIMEOUT_MS)))
  } catch (error) {
    if (error instanceof Error && error.message === TOO_MUCH_SITE_DATA) throw conflict(TOO_MUCH_SITE_DATA)
    throw new ApiError(502, "login_vm_unavailable", "The sign-in browser did not answer. Close it and start again.")
  }
}

export async function previewLoginVm(ctx: Ctx, actor: UserRow, id: string, targetDomains: string[]): Promise<LoginVmPreview> {
  const domains = normalizeDomains(targetDomains)
  const state = await capturedState(ctx, actor, id)
  return {
    domains: domains.map((domain) => {
      const kept = filterStorageState(state, [domain])
      return { domain, cookies: kept.cookies.length, origins: kept.origins.length }
    }),
    captured: storageSummary(state),
  }
}

export type LoginVmSave = { name: string; description: string; targetDomains: string[]; confidentiality: Confidentiality; acl: Principal[] }

export async function saveLoginVm(ctx: Ctx, actor: UserRow, id: string, save: LoginVmSave): Promise<string> {
  return confirmLoginVmSave(ctx, actor, id, save, minimalState(await capturedState(ctx, actor, id), save.targetDomains))
}

export function confirmLoginVmSave(ctx: Ctx, actor: UserRow, loginVmId: string, save: LoginVmSave, storageState: StorageState): string {
  const vm = ownLoginVm(ctx, actor, loginVmId)
  const teardown = () => ctx.runtime.destroyLoginVms((v) => v.id === loginVmId)
  try {
    const id = ctx.db.tx(() => {
      authorizeLoginVm(ctx, actor, vm)
      if (!vm.targetCredentialId) return createCredential(ctx, actor, { ...save, scope: vm.targetScope, kind: "storage_state", storageState })
      refreshStorageState(ctx, actor, vm.targetCredentialId, { targetDomains: save.targetDomains, storageState })
      return vm.targetCredentialId
    })
    teardown()
    return id
  } catch (e) {
    if (e instanceof ApiError && (e.status === 403 || e.status === 404 || e.code === "stale_target")) {
      teardown()
      throw forbidden(e.message)
    }
    throw e
  }
}
