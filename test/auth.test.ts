import { expect, test } from "vitest"

import { initAdmin } from "../src/daemon/core/auth.ts"
import { createInvite, setUserDisabled } from "../src/daemon/core/users.ts"
import { sha256hex } from "../src/daemon/crypto.ts"
import type { Snapshot } from "../src/shared/model.ts"
import { VirtualAuthenticator } from "./authenticator.ts"
import { client, ORIGIN, status } from "./client.ts"
import { addUser, testContext, world } from "./helpers.ts"

const PASSWORD = "correct horse battery"

async function initialized() {
  const ctx = testContext()
  const root = await initAdmin(ctx, { username: "Root", password: PASSWORD })
  return { ctx, root }
}

test("init creates exactly one first System Admin with an Argon2id hash", async () => {
  const { ctx, root } = await initialized()
  expect(root).toMatchObject({ username: "root", role: "system_admin" })
  expect(root.password_hash).toMatch(/^\$argon2id\$/)
  await expect(initAdmin(ctx, { username: "other", password: PASSWORD })).rejects.toMatchObject({ status: 409 })
})

test("password login sets an HttpOnly SameSite=Lax cookie stored only as a hash", async () => {
  const { ctx } = await initialized()
  const api = client(ctx)
  expect((await api("GET", "/api/snapshot")).status).toBe(401)
  expect((await api("POST", "/api/auth/login", { username: "root", password: "wrong password!" })).status).toBe(401)
  const res = await api("POST", "/api/auth/login", { username: " ROOT ", password: PASSWORD })
  expect(res.status).toBe(200)
  expect(res.headers.get("set-cookie")).toMatch(/^hortus=[\w-]+; Max-Age=2592000; Path=\/; HttpOnly; SameSite=Lax$/)
  expect(ctx.db.all<{ hash: string }>("SELECT hash FROM console_sessions")).toEqual([{ hash: sha256hex(api.token()) }])
  const snapshot = await api.json<Snapshot>("GET", "/api/snapshot")
  expect(snapshot.me.username).toBe("root")
  expect(snapshot.consoleSessions).toMatchObject([{ current: true }])
})

test("HTTPS deployments use a Secure __Host- cookie", async () => {
  const { ctx } = await initialized()
  ctx.config.console.base_url = "https://hortus.example.net"
  const res = await client(ctx)(
    "POST",
    "/api/auth/login",
    { username: "root", password: PASSWORD },
    { origin: "https://hortus.example.net", host: "hortus.example.net" },
  )
  expect(res.headers.get("set-cookie")).toMatch(/^__Host-hortus=.*; Secure/)
})

test("password attempts are rate limited per username", async () => {
  const { ctx } = await initialized()
  const api = client(ctx)
  const attempts = []
  for (let i = 0; i < 11; i++) attempts.push((await api("POST", "/api/auth/login", { username: "root", password: "wrong password!" })).status)
  expect(attempts.slice(0, 10)).toEqual(Array(10).fill(401))
  expect(attempts[10]).toBe(429)
  expect((await api("POST", "/api/auth/login", { username: "root", password: PASSWORD })).status).toBe(429)
})

test("sign-in attempts are rate limited per address whatever the username", async () => {
  const { ctx } = await initialized()
  const api = client(ctx)
  const attempts = []
  for (let i = 0; i < 31; i++) attempts.push((await api("POST", "/api/auth/login", { username: `nobody-${i}`, password: "wrong password!" })).status)
  expect(attempts.slice(0, 30)).toEqual(Array(30).fill(401))
  expect(attempts[30]).toBe(429)
})

test("a disabled account can't sign in with its passkey", async () => {
  const { ctx, root } = await initialized()
  const invite = createInvite(ctx, root, { role: "member", days: 7 })
  const authenticator = new VirtualAuthenticator(ORIGIN)
  const api = client(ctx)
  const registration = await api.json("POST", "/api/auth/enroll/passkey-options", { code: invite.code, username: "pat" })
  await api.json("POST", "/api/auth/enroll", {
    code: invite.code,
    username: "pat",
    passkey: { ceremonyId: registration.ceremonyId, response: authenticator.create(registration.options) },
  })
  const pat = (await api.json<Snapshot>("GET", "/api/snapshot")).me
  setUserDisabled(ctx, root, pat.id, true)
  const fresh = client(ctx)
  const challenge = await fresh.json("POST", "/api/auth/passkey/options")
  const res = await fresh("POST", "/api/auth/passkey/login", { ceremonyId: challenge.ceremonyId, response: authenticator.get(challenge.options) })
  expect(res.status).toBe(403)
  expect(ctx.db.all("SELECT 1 FROM console_sessions WHERE user_id = ?", pat.id)).toEqual([])
})

test("X-Forwarded-For is honoured only behind a trusted loopback proxy", async () => {
  const { ctx } = await initialized()
  const login = (ip: string) => client(ctx)("POST", "/api/auth/login", { username: "root", password: PASSWORD }, { "x-forwarded-for": `6.6.6.6, ${ip}` })
  await login("203.0.113.9")
  ctx.config.console.trust_proxy = true
  await login("203.0.113.9")
  ctx.config.console.tls = { cert: "c", key: "k" }
  await login("203.0.113.10")
  expect(ctx.db.all<{ address: string }>("SELECT address FROM console_sessions ORDER BY created").map((r) => r.address)).toEqual([
    "unknown",
    "203.0.113.9",
    "unknown",
  ])
})

test("invites are stored hashed, expire, and work once", async () => {
  const { ctx, root } = await initialized()
  const invite = createInvite(ctx, root, { role: "member", days: 7 })
  expect(invite.code).toMatch(/^[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{8}$/)
  expect(ctx.db.all<{ code_hash: string }>("SELECT code_hash FROM enroll_codes")).toEqual([{ code_hash: sha256hex(invite.code.replaceAll("-", "")) }])

  const api = client(ctx)
  expect((await api("POST", "/api/auth/enroll", { code: "nope", username: "dave", password: PASSWORD })).status).toBe(400)
  expect((await api("POST", "/api/auth/enroll", { code: invite.code, username: "dave", password: "short" })).status).toBe(400)
  expect((await api("POST", "/api/auth/enroll", { code: invite.code, username: "root", password: PASSWORD })).status).toBe(409)
  expect((await api("POST", "/api/auth/enroll", { code: invite.code, username: "dave", password: PASSWORD })).status).toBe(200)
  expect((await api.json<Snapshot>("GET", "/api/snapshot")).me).toMatchObject({ username: "dave", role: "member", hasPassword: true })
  expect((await client(ctx)("POST", "/api/auth/enroll", { code: invite.code, username: "erin", password: PASSWORD })).status).toBe(400)

  const expired = createInvite(ctx, root, { role: "member", days: 1 })
  ctx.db.run("UPDATE enroll_codes SET expires_at = '2000-01-01T00:00:00.000Z'")
  expect((await client(ctx)("POST", "/api/auth/enroll", { code: expired.code, username: "erin", password: PASSWORD })).status).toBe(400)
})

test("a passkey-only account can enroll, sign in, and cannot remove its last sign-in method", async () => {
  const { ctx, root } = await initialized()
  const invite = createInvite(ctx, root, { role: "member", days: 7 })
  const authenticator = new VirtualAuthenticator(ORIGIN)
  const api = client(ctx)
  const registration = await api.json("POST", "/api/auth/enroll/passkey-options", { code: invite.code, username: "pat" })
  await api.json("POST", "/api/auth/enroll", {
    code: invite.code,
    username: "pat",
    passkey: { ceremonyId: registration.ceremonyId, response: authenticator.create(registration.options) },
  })
  const enrolled = await api.json<Snapshot>("GET", "/api/snapshot")
  expect(enrolled.me).toMatchObject({ username: "pat", hasPassword: false })
  expect(enrolled.passkeys).toHaveLength(1)

  const fresh = client(ctx)
  const challenge = await fresh.json("POST", "/api/auth/passkey/options")
  await fresh.json("POST", "/api/auth/passkey/login", { ceremonyId: challenge.ceremonyId, response: authenticator.get(challenge.options) })
  expect((await fresh.json<Snapshot>("GET", "/api/snapshot")).me.username).toBe("pat")

  const replay = await client(ctx)("POST", "/api/auth/passkey/login", { ceremonyId: challenge.ceremonyId, response: authenticator.get(challenge.options) })
  expect(replay.status).toBe(400)
  const stranger = await client(ctx).json("POST", "/api/auth/passkey/options")
  const forged = await client(ctx)("POST", "/api/auth/passkey/login", {
    ceremonyId: stranger.ceremonyId,
    response: new VirtualAuthenticator(ORIGIN).get(stranger.options),
  })
  expect(forged.status).toBe(401)

  expect(await status(api.json("DELETE", `/api/me/passkeys/${enrolled.passkeys[0]!.id}`))).toBe(409)
  await api.json("PUT", "/api/me/password", { next: PASSWORD })
  await api.json("DELETE", `/api/me/passkeys/${enrolled.passkeys[0]!.id}`)
  expect(await status(api.json("DELETE", "/api/me/password", { current: PASSWORD }))).toBe(409)
})

test("a logged-in user can add a passkey and then drop the password", async () => {
  const { ctx, root } = await initialized()
  const api = client(ctx, root)
  const registration = await api.json("POST", "/api/me/passkeys/options")
  await api.json("POST", "/api/me/passkeys", {
    ceremonyId: registration.ceremonyId,
    response: new VirtualAuthenticator(ORIGIN).create(registration.options),
    device: "Laptop",
  })
  expect(await status(api.json("DELETE", "/api/me/password", { current: "not my password" }))).toBe(403)
  await api.json("DELETE", "/api/me/password", { current: PASSWORD })
  const snapshot = await api.json<Snapshot>("GET", "/api/snapshot")
  expect(snapshot.me.hasPassword).toBe(false)
  expect(snapshot.passkeys).toMatchObject([{ device: "Laptop" }])
})

test("adding a sign-in method without proving a password needs a recent sign-in", async () => {
  const { ctx, root } = await initialized()
  const api = client(ctx, root)
  const age = (minutes: number) => ctx.db.run("UPDATE console_sessions SET created = ?", new Date(Date.now() - minutes * 60_000).toISOString())
  const add = async (afterOptions = () => {}) => {
    const registration = await api.json("POST", "/api/me/passkeys/options")
    afterOptions()
    return api("POST", "/api/me/passkeys", {
      ceremonyId: registration.ceremonyId,
      response: new VirtualAuthenticator(ORIGIN).create(registration.options),
      device: "Laptop",
    })
  }
  const stale = await add(() => age(11))
  expect(stale.status).toBe(403)
  expect(((await stale.json()) as { error: { code: string } }).error.code).toBe("reauth_required")

  age(0)
  expect((await add()).status).toBe(200)
  await api.json("DELETE", "/api/me/password", { current: PASSWORD })
  age(11)
  expect(await status(api.json("PUT", "/api/me/password", { next: "a brand new password" }))).toBe(403)
})

test("changing a password needs the current one and signs out other browsers", async () => {
  const { ctx, root } = await initialized()
  const here = client(ctx, root)
  const elsewhere = client(ctx, root)
  expect(await status(here.json("PUT", "/api/me/password", { current: "wrong password!", next: "another long password" }))).toBe(403)
  await here.json("PUT", "/api/me/password", { current: PASSWORD, next: "another long password" })
  expect((await here("GET", "/api/snapshot")).status).toBe(200)
  expect((await elsewhere("GET", "/api/snapshot")).status).toBe(401)
})

test("sessions expire after 30 idle days and die with a disabled account", async () => {
  const { ctx, root } = await initialized()
  const invite = createInvite(ctx, root, { role: "member", days: 7 })
  const api = client(ctx)
  await api.json("POST", "/api/auth/enroll", { code: invite.code, username: "dave", password: PASSWORD })
  const dave = ctx.db.get<{ id: string }>("SELECT id FROM users WHERE username = 'dave'")!

  ctx.db.run("UPDATE console_sessions SET last_seen = ? WHERE user_id = ?", new Date(Date.now() - 31 * 24 * 3600 * 1000).toISOString(), dave.id)
  expect((await api("GET", "/api/snapshot")).status).toBe(401)

  await api.json("POST", "/api/auth/login", { username: "dave", password: PASSWORD })
  setUserDisabled(ctx, root, dave.id, true)
  expect((await api("GET", "/api/snapshot")).status).toBe(401)
  expect((await api("POST", "/api/auth/login", { username: "dave", password: PASSWORD })).status).toBe(403)
})

test("an admin password reset issues a one-time password and revokes sessions", async () => {
  const { ctx, root } = await initialized()
  const invite = createInvite(ctx, root, { role: "member", days: 7 })
  const dave = client(ctx)
  await dave.json("POST", "/api/auth/enroll", { code: invite.code, username: "dave", password: PASSWORD })
  const id = (await dave.json<Snapshot>("GET", "/api/snapshot")).me.id
  expect(await status(dave.json("POST", `/api/users/${id}/reset-password`))).toBe(403)
  const { password } = await client(ctx, root).json("POST", `/api/users/${id}/reset-password`)
  expect((await dave("GET", "/api/snapshot")).status).toBe(401)
  expect((await dave("POST", "/api/auth/login", { username: "dave", password })).status).toBe(200)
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

test("enrolling with a passkey ceremony that was started for an existing account is a 400, not a 500", async () => {
  const ctx = testContext()
  const root = await initAdmin(ctx, { username: "root", password: PASSWORD })
  const invite = createInvite(ctx, root, { role: "member", days: 7 })
  const registration = await client(ctx, root).json("POST", "/api/me/passkeys/options")
  const res = await client(ctx)("POST", "/api/auth/enroll", {
    code: invite.code,
    username: "newcomer",
    passkey: { ceremonyId: registration.ceremonyId, response: new VirtualAuthenticator(ORIGIN).create(registration.options) },
  })
  expect(res.status).toBe(400)
})
