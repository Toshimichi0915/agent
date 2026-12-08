import { expect, test } from "vitest"

import { initAdmin } from "../src/daemon/core/auth.ts"
import { createInvite } from "../src/daemon/core/users.ts"
import { VirtualAuthenticator } from "./authenticator.ts"
import { client, ORIGIN } from "./client.ts"
import { testContext } from "./helpers.ts"

const PASSWORD = "correct horse battery"

test("a Console session cannot replace a password it never proved by removing it first", async () => {
  const ctx = testContext()
  const root = await initAdmin(ctx, { username: "root", password: PASSWORD })
  const invite = createInvite(ctx, root, { role: "member", days: 7 })
  const victim = client(ctx)
  await victim.json("POST", "/api/auth/enroll", { code: invite.code, username: "dave", password: PASSWORD })
  const authenticator = new VirtualAuthenticator(ORIGIN)
  const registration = await victim.json("POST", "/api/me/passkeys/options")
  await victim.json("POST", "/api/me/passkeys", { ceremonyId: registration.ceremonyId, response: authenticator.create(registration.options), device: "Key" })

  const thief = client(ctx)
  const stolen = { cookie: `hortus=${victim.token()}` }
  expect((await thief("PUT", "/api/me/password", { next: "attacker chosen password" }, stolen)).status).toBe(403)

  await thief("DELETE", "/api/me/password", undefined, stolen)
  await thief("PUT", "/api/me/password", { next: "attacker chosen password" }, stolen)

  expect((await client(ctx)("POST", "/api/auth/login", { username: "dave", password: "attacker chosen password" })).status).toBe(401)
})
