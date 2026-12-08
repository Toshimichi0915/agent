import { expect, test } from "vitest"

import { VirtualAuthenticator } from "./authenticator.ts"
import { client, ORIGIN } from "./client.ts"
import { addUser, testContext } from "./helpers.ts"

// finishCeremony splits the id on "." and checks the seal of the first two parts, but remembers the WHOLE id as redeemed.
// Appending ".anything" gives a fresh, still validly sealed id, so a ceremony "works once" no longer holds: a captured
// passkey sign-in (synced passkeys report a signature counter of 0) can be replayed for new Console sessions for 5 minutes.
test("a passkey sign-in captured once cannot be replayed by appending a suffix to its ceremonyId", async () => {
  const ctx = testContext()
  const pat = addUser(ctx, "pat")
  const authenticator = new VirtualAuthenticator(ORIGIN)
  const zeroCounter = () => Object.assign(authenticator, { counter: -1 })
  const me = client(ctx, pat)
  const registration = await me.json("POST", "/api/me/passkeys/options")
  zeroCounter()
  await me.json("POST", "/api/me/passkeys", { ceremonyId: registration.ceremonyId, response: authenticator.create(registration.options), device: "Phone" })

  const anon = client(ctx)
  const login = await anon.json("POST", "/api/auth/passkey/options")
  zeroCounter()
  const captured = { ceremonyId: login.ceremonyId, response: authenticator.get(login.options) }
  expect((await anon("POST", "/api/auth/passkey/login", captured)).status).toBe(200)

  const attacker = client(ctx)
  const replay = await attacker("POST", "/api/auth/passkey/login", { ...captured, ceremonyId: `${captured.ceremonyId}.replay` })
  expect(replay.status).toBe(400)
  expect(ctx.db.all("SELECT 1 FROM console_sessions WHERE user_id = ?", pat.id)).toHaveLength(2)
})

// Same root cause: every suffixed variant is stored as a separate redeemed id (the id is any length up to the 1 MiB body cap),
// and POST /api/me/passkeys has no rate limit, so one freshly signed-in member can make the daemon hold gigabytes for 5 minutes.
test("suffixed variants of one ceremonyId do not each take memory in the redeemed set", async () => {
  const ctx = testContext()
  const pat = addUser(ctx, "pat")
  const me = client(ctx, pat)
  const registration = await me.json("POST", "/api/me/passkeys/options")
  const response = new VirtualAuthenticator(ORIGIN).create(registration.options)
  const padding = "x".repeat(256 * 1024)
  for (let n = 0; n < 20; n++) await me("POST", "/api/me/passkeys", { ceremonyId: `${registration.ceremonyId}.${n}${padding}`, response, device: "x" })
  const retained = [...ctx.auth.usedCeremonies.keys()].reduce((sum, id) => sum + id.length, 0)
  expect(ctx.auth.usedCeremonies.size).toBeLessThanOrEqual(1)
  expect(retained).toBeLessThan(64 * 1024)
})
