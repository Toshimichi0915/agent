import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { claimHome } from "../src/daemon/cli-server.ts"
import { createContext } from "../src/daemon/context.ts"
import { aclPrincipals } from "../src/daemon/core/acl.ts"
import { initAdmin } from "../src/daemon/core/auth.ts"
import { createGroup, deleteGroup } from "../src/daemon/core/groups.ts"
import { confirmLoginVmSave, startLoginVm } from "../src/daemon/core/loginvm.ts"
import { createCredential } from "../src/daemon/core/resources.ts"
import { createInvite, setUserDisabled } from "../src/daemon/core/users.ts"
import { VirtualAuthenticator } from "./authenticator.ts"
import { client, ORIGIN } from "./client.ts"
import { addUser, testContext, world } from "./helpers.ts"

const EMPTY_STATE = { cookies: [], origins: [] }
const SAVE = { name: "login", description: "", targetDomains: ["example.com"], confidentiality: "PRIVATE" as const, acl: [] }
const HEADERS = { origin: ORIGIN, host: "localhost:7443", "x-hortus": "1", "content-type": "application/json" }

test("a malformed JSON body is answered with 400, not 500", async () => {
  const { ctx, root } = world()
  const api = client(ctx, root)
  const res = await api.raw("/api/groups", { method: "POST", headers: HEADERS, body: "{not json" })
  expect(res.status).toBe(400)
})

test("resetting the password of an unknown user is a 404", async () => {
  const { ctx, root } = world()
  expect((await client(ctx, root)("POST", "/api/users/u_missing/reset-password")).status).toBe(404)
})

test("a System Admin disabled while their reset-password request is in flight cannot complete it", async () => {
  const { ctx, root, alice } = world()
  const other = addUser(ctx, "other-admin", "system_admin")
  ctx.db.run("UPDATE users SET password_hash = 'before' WHERE id = ?", alice.id)
  const pending = client(ctx, root)("POST", `/api/users/${alice.id}/reset-password`)
  setUserDisabled(ctx, other, root.id, true)
  await pending
  expect(ctx.db.get<{ password_hash: string }>("SELECT password_hash FROM users WHERE id = ?", alice.id)!.password_hash).toBe("before")
})

test("Confirm Save with an access list naming a group that no longer exists is a 403 and tears the browser down", () => {
  const { ctx, alice, team } = world()
  let destroyed = false
  const vm = startLoginVm(ctx, alice, { targetScope: `group:${team}`, targetCredentialId: null, workspaceId: null }, () => ({
    destroy: () => (destroyed = true),
  }))
  expect(() => confirmLoginVmSave(ctx, alice, vm.id, { ...SAVE, acl: [{ kind: "group", id: "g_deleted" }] }, EMPTY_STATE)).toThrow(
    expect.objectContaining({ status: 403 }),
  )
  expect(destroyed).toBe(true)
})

test("an in-place Login VM refresh preserves the credential's access list", () => {
  const { ctx, root, team } = world()
  const reviewers = createGroup(ctx, root, "reviewers")
  const cred = createCredential(ctx, root, {
    ...SAVE,
    scope: `group:${team}`,
    kind: "storage_state",
    storageState: EMPTY_STATE,
    acl: [{ kind: "group", id: reviewers }],
  })
  deleteGroup(ctx, root, reviewers)
  expect(aclPrincipals(ctx, "credential", cred)).toEqual([])
  const vm = startLoginVm(ctx, root, { targetScope: `group:${team}`, targetCredentialId: cred, workspaceId: null }, () => ({ destroy: () => {} }))
  confirmLoginVmSave(ctx, root, vm.id, SAVE, EMPTY_STATE)
  expect(aclPrincipals(ctx, "credential", cred)).toEqual([])
})

test("the database's WAL and SHM files are private even when HORTUS_HOME already existed with a lax mode", () => {
  mkdirSync(join(import.meta.dirname, "../.tmp"), { recursive: true })
  const home = mkdtempSync(join(import.meta.dirname, "../.tmp/review-home-"))
  try {
    rmSync(home, { recursive: true })
    mkdirSync(home, { mode: 0o755 })
    const ctx = createContext(home)
    try {
      ctx.db.tx(() => ctx.db.run("INSERT INTO groups (id, name, created) VALUES ('g', 'g', 'now')"))
      for (const file of ["db.sqlite-wal", "db.sqlite-shm"]) expect((statSync(join(home, file)).mode & 0o077).toString(8)).toBe("0")
    } finally {
      ctx.db.close()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test("pointing an MCP server at another origin requires re-entering its secret headers", async () => {
  const { ctx, alice } = world()
  const api = client(ctx, alice)
  const body = { scope: `user:${alice.id}`, name: "tracker", confidentiality: "PRIVATE" }
  const { id } = await api.json("POST", "/api/mcp-servers", {
    ...body,
    url: "https://mcp.example.com/mcp",
    headers: [{ name: "Authorization", value: "Bearer hidden", secret: true }],
  })
  const res = await api("PUT", `/api/mcp-servers/${id}`, {
    ...body,
    url: "https://attacker.example/mcp",
    headers: [{ name: "Authorization", value: null, secret: true }],
  })
  expect(res.status).toBe(400)
})

test("enrolling with a passkey ceremony that was started for an existing account is a 400, not a 500", async () => {
  const ctx = testContext()
  const root = await initAdmin(ctx, { username: "root", password: "correct horse battery" })
  const invite = createInvite(ctx, root, { role: "member", days: 7 })
  const registration = await client(ctx, root).json("POST", "/api/me/passkeys/options")
  const res = await client(ctx)("POST", "/api/auth/enroll", {
    code: invite.code,
    username: "newcomer",
    passkey: { ceremonyId: registration.ceremonyId, response: new VirtualAuthenticator(ORIGIN).create(registration.options) },
  })
  expect(res.status).toBe(400)
})

test("a second daemon on the same home is refused until the first one stops", async () => {
  const ctx = testContext()
  const first = await claimHome(ctx.paths)
  await expect(claimHome(ctx.paths)).rejects.toThrow("Another hortusd is already running")
  first.close()
  const next = await claimHome(ctx.paths)
  next.close()
})
