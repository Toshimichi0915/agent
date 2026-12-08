import { expect, test, vi } from "vitest"

import { aclPrincipals } from "../src/daemon/core/acl.ts"
import { createGroup, deleteGroup, setGroupMember } from "../src/daemon/core/groups.ts"
import {
  confirmLoginVmSave,
  issueLoginVmTicket,
  LOGIN_VM_LIFETIME_MS,
  redeemLoginVmTicket,
  startLoginVm,
  type LoginVmTarget,
} from "../src/daemon/core/loginvm.ts"
import { createCredential, deleteScoped, filterStorageState, type StorageState } from "../src/daemon/core/resources.ts"
import { setUserRole } from "../src/daemon/core/users.ts"
import { deleteWorkspace } from "../src/daemon/core/workspaces.ts"
import { openJson } from "../src/daemon/crypto.ts"
import type { UserRow } from "../src/daemon/db/rows.ts"
import type { Scope } from "../src/shared/model.ts"
import { addUser, world, type World } from "./helpers.ts"

const STATE: StorageState = {
  cookies: [{ name: "sid", value: "cookie-value-1234567890", domain: ".example.com", path: "/", httpOnly: true }],
  origins: [{ origin: "https://app.example.com", localStorage: [{ name: "token", value: "ls-value" }] }],
}
const SAVE = { name: "example-login", description: "", targetDomains: ["example.com"], confidentiality: "PRIVATE" as const, acl: [] }

function launch(w: World, actor: UserRow, target: Partial<LoginVmTarget> & { targetScope: Scope }) {
  const state = { destroyed: false }
  const vm = startLoginVm(w.ctx, actor, { targetCredentialId: null, workspaceId: null, ...target }, () => ({ destroy: () => (state.destroyed = true) }))
  return { vm, state }
}

function storageCredential({ ctx }: World, actor: UserRow, scope: Scope, extra: object = {}) {
  return createCredential(ctx, actor, { ...SAVE, scope, kind: "storage_state", storageState: STATE, ...extra })
}

test("launch requires live authority over the target scope", () => {
  const w = world()
  const { root, alice, bob, carol, team } = w
  const replaced = launch(w, alice, { targetScope: `user:${alice.id}` })
  launch(w, alice, { targetScope: `group:${team}` })
  expect([replaced.state.destroyed, w.ctx.runtime.loginVms.size]).toEqual([true, 1])
  launch(w, bob, { targetScope: `user:${bob.id}` })
  expect(() => launch(w, bob, { targetScope: `group:${team}` })).toThrow(/can't capture sign-ins/)
  expect(() => launch(w, alice, { targetScope: `user:${bob.id}` })).toThrow(/can't capture sign-ins/)
  expect(() => launch(w, alice, { targetScope: "global" })).toThrow(/can't capture sign-ins/)
  expect(() => launch(w, root, { targetScope: "group:gone" })).toThrow(/can't capture sign-ins/)
  expect(() => launch(w, carol, { targetScope: `user:${carol.id}` })).toThrow(/All sign-in browsers are in use/)
  expect(w.ctx.runtime.loginVms.size).toBe(2)
})

test("an in-place refresh needs an existing credential in the same scope that the user may edit", () => {
  const w = world()
  const { ctx, root, alice, team } = w
  const mine = storageCredential(w, alice, `user:${alice.id}`)
  const env = createCredential(ctx, alice, { ...SAVE, name: "env", scope: `user:${alice.id}`, kind: "env", env: [{ key: "K", value: "v", secret: true }] })
  const arbitrary = storageCredential(w, root, `group:${team}`, { name: "arbitrary", acl: [{ kind: "user", id: alice.id }] })
  expect(() => launch(w, alice, { targetScope: `group:${team}`, targetCredentialId: mine })).toThrow(/not found/)
  expect(() => launch(w, alice, { targetScope: `user:${alice.id}`, targetCredentialId: env })).toThrow(/not a browser sign-in/)
  expect(() => launch(w, alice, { targetScope: `user:${alice.id}`, targetCredentialId: "missing" })).toThrow(/not found/)
  expect(() => launch(w, alice, { targetScope: `group:${team}`, targetCredentialId: arbitrary })).toThrow(/can't refresh/)
  launch(w, alice, { targetScope: `user:${alice.id}`, targetCredentialId: mine })
})

test("a workspace's network can only be borrowed for credentials of matching scope", () => {
  const w = world()
  const { root, alice, bob, carol, team, teamWs, aliceWs } = w
  expect(() => launch(w, alice, { targetScope: `user:${alice.id}`, workspaceId: teamWs })).toThrow(/only be used for its own credentials/)
  expect(() => launch(w, alice, { targetScope: `group:${team}`, workspaceId: aliceWs })).toThrow(/only be used for its own credentials/)
  expect(() => launch(w, bob, { targetScope: `user:${bob.id}`, workspaceId: teamWs })).toThrow(/only be used for its own credentials/)
  expect(() => launch(w, carol, { targetScope: `user:${carol.id}`, workspaceId: teamWs })).toThrow(/not found/)
  expect(() => launch(w, alice, { targetScope: `user:${alice.id}`, workspaceId: "missing" })).toThrow(/not found/)
  launch(w, alice, { targetScope: `group:${team}`, workspaceId: teamWs })
  launch(w, root, { targetScope: "global", workspaceId: teamWs })
})

test("saving creates an encrypted credential and destroys the browser", () => {
  const w = world()
  const { ctx, alice } = w
  const { vm, state } = launch(w, alice, { targetScope: `user:${alice.id}` })
  const id = confirmLoginVmSave(ctx, alice, vm.id, SAVE, STATE)
  const row = ctx.db.get<{ scope: string; kind: string; encrypted_blob: Buffer }>("SELECT * FROM credentials WHERE id = ?", id)!
  expect(row).toMatchObject({ scope: `user:${alice.id}`, kind: "storage_state" })
  expect(row.encrypted_blob.includes("cookie-value-1234567890")).toBe(false)
  expect(openJson(ctx.key, row.encrypted_blob)).toEqual(STATE)
  expect(state.destroyed).toBe(true)
  expect(ctx.runtime.loginVms.size).toBe(0)
})

test("an in-place refresh keeps the credential's identity and replaces only its contents", () => {
  const w = world()
  const { ctx, alice } = w
  const id = storageCredential(w, alice, `user:${alice.id}`)
  const { vm } = launch(w, alice, { targetScope: `user:${alice.id}`, targetCredentialId: id })
  const fresh: StorageState = { cookies: [], origins: [] }
  expect(confirmLoginVmSave(ctx, alice, vm.id, { ...SAVE, name: "ignored", confidentiality: "PUBLIC" }, fresh)).toBe(id)
  const row = ctx.db.get<{ name: string; confidentiality: string; encrypted_blob: Buffer }>("SELECT * FROM credentials WHERE id = ?", id)!
  expect(row).toMatchObject({ name: "example-login", confidentiality: "PRIVATE" })
  expect(openJson(ctx.key, row.encrypted_blob)).toEqual(fresh)
})

test("save re-checks the submitted parameters and tears the browser down on a permission failure", () => {
  const w = world()
  const { ctx, alice, team } = w
  const other = addUser(ctx, "other")
  const attempts: [object, RegExp][] = [
    [{ confidentiality: "PUBLIC" }, /Only a System Admin/],
    [{ acl: [{ kind: "user", id: other.id }] }, /Only a System Admin/],
  ]
  for (const [extra, message] of attempts) {
    const { vm, state } = launch(w, alice, { targetScope: `group:${team}` })
    expect(() => confirmLoginVmSave(ctx, alice, vm.id, { ...SAVE, ...extra }, STATE)).toThrow(message)
    expect(state.destroyed).toBe(true)
  }
  expect(ctx.db.all("SELECT * FROM credentials")).toEqual([])
})

test("save fails closed when authority was lost after launch", () => {
  const w = world()
  const { ctx, root, alice, bob, team, teamWs } = w
  setGroupMember(ctx, root, team, bob.id, true)
  const { vm, state } = launch(w, bob, { targetScope: `group:${team}`, workspaceId: teamWs })
  ctx.db.run("UPDATE group_members SET is_admin = 0 WHERE user_id = ?", bob.id)
  expect(() => confirmLoginVmSave(ctx, bob, vm.id, SAVE, STATE)).toThrow(expect.objectContaining({ status: 403 }))
  expect(state.destroyed).toBe(true)
  expect(alice).toBeTruthy()
})

test("a recoverable validation error keeps the browser open", () => {
  const w = world()
  const { ctx, alice } = w
  storageCredential(w, alice, `user:${alice.id}`)
  const { vm, state } = launch(w, alice, { targetScope: `user:${alice.id}` })
  expect(() => confirmLoginVmSave(ctx, alice, vm.id, SAVE, STATE)).toThrow(expect.objectContaining({ status: 409 }))
  expect(state.destroyed).toBe(false)
  confirmLoginVmSave(ctx, alice, vm.id, { ...SAVE, name: "second" }, STATE)
})

test("only the person who started a browser can save from it", () => {
  const w = world()
  const { ctx, root, alice } = w
  const { vm, state } = launch(w, alice, { targetScope: `user:${alice.id}` })
  expect(() => confirmLoginVmSave(ctx, root, vm.id, SAVE, STATE)).toThrow(/not found/)
  expect(state.destroyed).toBe(false)
})

test("browsers die with the workspace, credential or admin rights they depend on", async () => {
  const w = world()
  const { ctx, root, alice, bob, team, teamWs } = w
  ctx.config.vm.max_login = 10
  const cred = storageCredential(w, alice, `group:${team}`)
  const forWorkspace = launch(w, alice, { targetScope: `group:${team}`, workspaceId: teamWs })
  const forCredential = launch(w, root, { targetScope: `group:${team}`, targetCredentialId: cred })
  const personal = launch(w, bob, { targetScope: `user:${bob.id}` })
  const second = addUser(ctx, "second", "system_admin")
  const asAdmin = launch(w, second, { targetScope: "global" })

  deleteScoped(ctx, alice, "credential", cred)
  expect([forWorkspace, forCredential, personal].map((l) => l.state.destroyed)).toEqual([false, true, false])
  await deleteWorkspace(ctx, root, teamWs)
  expect([forWorkspace, personal].map((l) => l.state.destroyed)).toEqual([true, false])
  setUserRole(ctx, root, second.id, "member")
  expect(asAdmin.state.destroyed).toBe(true)
})

test("a browser lives for 15 minutes at most; saving or closing it earlier cancels the deadline", () => {
  vi.useFakeTimers()
  try {
    const w = world()
    const { ctx, alice, bob } = w
    const expiring = launch(w, alice, { targetScope: `user:${alice.id}` })
    expect(expiring.vm.expiresAt - Date.now()).toBe(15 * 60_000)
    let destroyed = 0
    const saved = startLoginVm(ctx, bob, { targetScope: `user:${bob.id}`, targetCredentialId: null, workspaceId: null }, () => ({
      destroy: () => void destroyed++,
    }))
    confirmLoginVmSave(ctx, bob, saved.id, SAVE, STATE)
    vi.advanceTimersByTime(LOGIN_VM_LIFETIME_MS - 1)
    expect([expiring.state.destroyed, ctx.runtime.loginVms.size]).toEqual([false, 1])
    vi.advanceTimersByTime(1)
    expect([expiring.state.destroyed, ctx.runtime.loginVms.size, destroyed]).toEqual([true, 0, 1])
  } finally {
    vi.useRealTimers()
  }
})

test("nothing boots while the host is low on disk", () => {
  const w = world()
  const { ctx, alice } = w
  ctx.config.workspaces.min_free_disk_mb = Number.MAX_SAFE_INTEGER
  let boots = 0
  const start = () =>
    startLoginVm(ctx, alice, { targetScope: `user:${alice.id}`, targetCredentialId: null, workspaceId: null }, () => ({ destroy: () => {}, boots: boots++ }))
  expect(start).toThrow(expect.objectContaining({ status: 507, code: "host_disk_low" }))
  expect([boots, ctx.runtime.loginVms.size]).toEqual([0, 0])
})

test("a browser is destroyed when its VM exits or never comes up", async () => {
  const w = world()
  const { ctx, alice, bob } = w
  const target = (user: UserRow) => ({ targetScope: `user:${user.id}` as const, targetCredentialId: null, workspaceId: null })
  let exit = () => {}
  const exited = new Promise<void>((resolve) => (exit = resolve))
  const running = startLoginVm(ctx, alice, target(alice), () => ({ destroy: () => {}, guest: Promise.resolve({ exited, exec: {}, vnc: null } as never) }))
  const failing = startLoginVm(ctx, bob, target(bob), () => ({ destroy: () => {}, guest: Promise.reject(new Error("boot failed")) }))
  await expect(failing.guest).rejects.toThrow("boot failed")
  await vi.waitFor(() => expect([...ctx.runtime.loginVms.keys()]).toEqual([running.id]))
  exit()
  await vi.waitFor(() => expect(ctx.runtime.loginVms.size).toBe(0))
})

test("a ticket works once, only for the console session that asked, and dies with the browser", () => {
  const w = world()
  const { ctx, alice, bob } = w
  const { vm } = launch(w, alice, { targetScope: `user:${alice.id}` })
  expect(() => issueLoginVmTicket(ctx, bob, vm.id, "bob-session")).toThrow(/not found/)

  const first = issueLoginVmTicket(ctx, alice, vm.id, "session-a")
  expect(redeemLoginVmTicket(vm, ["hortus.vnc", "wrong"], "session-a")).toBe(false)
  expect(redeemLoginVmTicket(vm, ["hortus.vnc", first], "session-a")).toBe(true)
  expect(redeemLoginVmTicket(vm, ["hortus.vnc", first], "session-a")).toBe(false)

  const other = issueLoginVmTicket(ctx, alice, vm.id, "session-a")
  expect(redeemLoginVmTicket(vm, [other], "session-b")).toBe(false)
  expect(redeemLoginVmTicket(vm, [other], "session-a")).toBe(false)

  const last = issueLoginVmTicket(ctx, alice, vm.id, "session-a")
  let closed = 0
  vm.viewer = { close: () => void closed++ }
  ctx.runtime.destroyLoginVms(() => true)
  expect([closed, vm.ticket, redeemLoginVmTicket(vm, [last], "session-a")]).toEqual([1, null, false])
})

test("the storage filter keeps a domain and its subdomains and nothing that merely contains its name", () => {
  const cookie = (domain: string) => ({ name: "c", value: domain, domain, path: "/" })
  const origin = (url: string) => ({ origin: url, localStorage: [{ name: "k", value: url }] })
  const state: StorageState = {
    cookies: [
      "example.com",
      ".example.com",
      "App.Example.com",
      "a.b.example.com",
      "notexample.com",
      "example.com.evil.test",
      "example.co",
      "xexample.com",
      "com",
    ].map(cookie),
    origins: [
      "https://example.com",
      "http://login.example.com:8443",
      "https://notexample.com",
      "https://example.com.evil.test",
      "https://evil.test/?example.com",
      "not a url",
      "https://example.com@evil.test",
    ].map(origin),
  }
  const kept = filterStorageState(state, [" .Example.COM "])
  expect(kept.cookies.map((c) => c.domain)).toEqual(["example.com", ".example.com", "App.Example.com", "a.b.example.com"])
  expect(kept.origins.map((o) => o.origin)).toEqual(["https://example.com", "http://login.example.com:8443"])
  expect(filterStorageState(state, ["b.example.com", "evil.test"]).cookies.map((c) => c.domain)).toEqual(["a.b.example.com", "example.com.evil.test"])
  expect(filterStorageState(state, [])).toEqual({ cookies: [], origins: [] })
  expect(() => filterStorageState(state, ["exa mple.com"])).toThrow(expect.objectContaining({ status: 400 }))
})

test("Confirm Save with an access list naming a group that no longer exists is a 403 and tears the browser down", () => {
  const w = world()
  const { vm, state } = launch(w, w.alice, { targetScope: `group:${w.team}` })
  expect(() => confirmLoginVmSave(w.ctx, w.alice, vm.id, { ...SAVE, acl: [{ kind: "group", id: "g_deleted" }] }, { cookies: [], origins: [] })).toThrow(
    expect.objectContaining({ status: 403 }),
  )
  expect(state.destroyed).toBe(true)
})

test("an in-place Login VM refresh preserves the credential's access list", () => {
  const w = world()
  const reviewers = createGroup(w.ctx, w.root, "reviewers")
  const cred = storageCredential(w, w.root, `group:${w.team}`, { acl: [{ kind: "group", id: reviewers }] })
  deleteGroup(w.ctx, w.root, reviewers)
  expect(aclPrincipals(w.ctx, "credential", cred)).toEqual([])
  const { vm } = launch(w, w.root, { targetScope: `group:${w.team}`, targetCredentialId: cred })
  confirmLoginVmSave(w.ctx, w.root, vm.id, SAVE, STATE)
  expect(aclPrincipals(w.ctx, "credential", cred)).toEqual([])
})
