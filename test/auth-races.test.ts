import { expect, test, vi } from "vitest"

const hooks = vi.hoisted(() => ({
  afterVerify: undefined as undefined | (() => unknown),
  afterHash: undefined as undefined | (() => unknown),
  afterPasskeyVerify: undefined as undefined | (() => unknown),
}))

vi.mock("@node-rs/argon2", async (importOriginal) => {
  const real = await importOriginal<typeof import("@node-rs/argon2")>()
  return {
    ...real,
    verify: async (...args: Parameters<typeof real.verify>) => {
      const result = await real.verify(...args)
      const hook = hooks.afterVerify
      hooks.afterVerify = undefined
      await hook?.()
      return result
    },
    hash: async (...args: Parameters<typeof real.hash>) => {
      const result = await real.hash(...args)
      const hook = hooks.afterHash
      hooks.afterHash = undefined
      await hook?.()
      return result
    },
  }
})

vi.mock("@simplewebauthn/server", async (importOriginal) => {
  const real = await importOriginal<typeof import("@simplewebauthn/server")>()
  return {
    ...real,
    verifyAuthenticationResponse: async (...args: Parameters<typeof real.verifyAuthenticationResponse>) => {
      const result = await real.verifyAuthenticationResponse(...args)
      const hook = hooks.afterPasskeyVerify
      hooks.afterPasskeyVerify = undefined
      await hook?.()
      return result
    },
  }
})

const { initAdmin, resetPassword } = await import("../src/daemon/core/auth.ts")
const { createInvite, setUserDisabled } = await import("../src/daemon/core/users.ts")
const { VirtualAuthenticator } = await import("./authenticator.ts")
const { client, ORIGIN } = await import("./client.ts")
const { addUser, testContext } = await import("./helpers.ts")

const PASSWORD = "correct horse battery"

async function setup() {
  const ctx = testContext()
  const root = await initAdmin(ctx, { username: "root", password: PASSWORD })
  const invite = createInvite(ctx, root, { role: "member", days: 7 })
  await client(ctx).json("POST", "/api/auth/enroll", { code: invite.code, username: "dave", password: PASSWORD })
  const dave = ctx.db.get<{ id: string }>("SELECT id FROM users WHERE username = 'dave'")!
  ctx.db.run("DELETE FROM console_sessions")
  return { ctx, root, dave }
}

test("a password login whose Argon2 check overlaps a disable leaves no session behind for the disabled account", async () => {
  const { ctx, root, dave } = await setup()
  hooks.afterVerify = () => setUserDisabled(ctx, root, dave.id, true)
  const res = await client(ctx)("POST", "/api/auth/login", { username: "dave", password: PASSWORD })
  expect(res.status).not.toBe(200)
  expect(ctx.db.all("SELECT 1 FROM console_sessions WHERE user_id = ?", dave.id)).toEqual([])
})

test("a password login with the old password that overlaps an admin password reset is refused", async () => {
  const { ctx, dave } = await setup()
  hooks.afterVerify = () => resetPassword(ctx, "operator", dave.id)
  const res = await client(ctx)("POST", "/api/auth/login", { username: "dave", password: PASSWORD })
  expect(res.status).toBe(401)
  expect(ctx.db.all("SELECT 1 FROM console_sessions WHERE user_id = ?", dave.id)).toEqual([])
})

test("a password change from a Console session revoked while it was hashing does not take effect", async () => {
  const { ctx, dave } = await setup()
  const api = client(ctx)
  await api.json("POST", "/api/auth/login", { username: "dave", password: PASSWORD })
  const before = ctx.db.get<{ password_hash: string }>("SELECT password_hash FROM users WHERE id = ?", dave.id)!.password_hash
  hooks.afterHash = () => ctx.db.run("DELETE FROM console_sessions WHERE user_id = ?", dave.id)
  const res = await api("PUT", "/api/me/password", { current: PASSWORD, next: "attacker chosen password" })
  expect(res.status).not.toBe(200)
  expect(ctx.db.get<{ password_hash: string }>("SELECT password_hash FROM users WHERE id = ?", dave.id)!.password_hash).toBe(before)
})

test("a passkey removed while its sign-in assertion is being verified can no longer sign in", async () => {
  const ctx = testContext()
  const pat = addUser(ctx, "pat")
  const authenticator = new VirtualAuthenticator(ORIGIN)
  const me = client(ctx, pat)
  const registration = await me.json("POST", "/api/me/passkeys/options")
  await me.json("POST", "/api/me/passkeys", { ceremonyId: registration.ceremonyId, response: authenticator.create(registration.options), device: "Key" })
  ctx.db.run("DELETE FROM console_sessions")
  const fresh = client(ctx)
  const challenge = await fresh.json("POST", "/api/auth/passkey/options")
  hooks.afterPasskeyVerify = () => ctx.db.run("DELETE FROM passkeys WHERE user_id = ?", pat.id)
  const res = await fresh("POST", "/api/auth/passkey/login", { ceremonyId: challenge.ceremonyId, response: authenticator.get(challenge.options) })
  expect(res.status).toBe(401)
  expect(ctx.db.all("SELECT 1 FROM console_sessions WHERE user_id = ?", pat.id)).toEqual([])
})
