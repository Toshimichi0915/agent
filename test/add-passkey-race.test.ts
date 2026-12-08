import { expect, test, vi } from "vitest"

const hooks = vi.hoisted(() => ({ afterRegistrationVerify: undefined as undefined | (() => unknown) }))

vi.mock("@simplewebauthn/server", async (importOriginal) => {
  const real = await importOriginal<typeof import("@simplewebauthn/server")>()
  return {
    ...real,
    verifyRegistrationResponse: async (...args: Parameters<typeof real.verifyRegistrationResponse>) => {
      const result = await real.verifyRegistrationResponse(...args)
      const hook = hooks.afterRegistrationVerify
      hooks.afterRegistrationVerify = undefined
      await hook?.()
      return result
    },
  }
})

const { resetPassword } = await import("../src/daemon/core/auth.ts")
const { VirtualAuthenticator } = await import("./authenticator.ts")
const { client, ORIGIN } = await import("./client.ts")
const { addUser, testContext } = await import("./helpers.ts")

test("a passkey added from a Console session that an admin password reset signed out mid-verification is not kept", async () => {
  const ctx = testContext()
  const pat = addUser(ctx, "pat")
  const stolen = client(ctx, pat)
  const authenticator = new VirtualAuthenticator(ORIGIN)
  const registration = await stolen.json("POST", "/api/me/passkeys/options")
  hooks.afterRegistrationVerify = () => resetPassword(ctx, "operator", pat.id)
  const res = await stolen("POST", "/api/me/passkeys", {
    ceremonyId: registration.ceremonyId,
    response: authenticator.create(registration.options),
    device: "Attacker",
  })
  expect(ctx.db.all("SELECT 1 FROM console_sessions WHERE user_id = ?", pat.id)).toEqual([])
  expect(res.status).not.toBe(200)
  expect(ctx.db.all("SELECT 1 FROM passkeys WHERE user_id = ?", pat.id)).toEqual([])
})
