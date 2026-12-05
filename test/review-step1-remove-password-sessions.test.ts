import { expect, test } from "vitest"

import { initAdmin } from "../src/daemon/core/auth.ts"
import { createInvite } from "../src/daemon/core/users.ts"
import { VirtualAuthenticator } from "./authenticator.ts"
import { client, ORIGIN } from "./client.ts"
import { testContext } from "./helpers.ts"

const PASSWORD = "correct horse battery"

test("removing a password signs out the other Console sessions, like changing it does", async () => {
  const ctx = testContext()
  const root = await initAdmin(ctx, { username: "root", password: PASSWORD })
  const invite = createInvite(ctx, root, { role: "member", days: 7 })
  const owner = client(ctx)
  await owner.json("POST", "/api/auth/enroll", { code: invite.code, username: "dave", password: PASSWORD })
  const authenticator = new VirtualAuthenticator(ORIGIN)
  const registration = await owner.json("POST", "/api/me/passkeys/options")
  await owner.json("POST", "/api/me/passkeys", { ceremonyId: registration.ceremonyId, response: authenticator.create(registration.options), device: "Key" })

  const elsewhere = client(ctx)
  await elsewhere.json("POST", "/api/auth/login", { username: "dave", password: PASSWORD })
  expect((await elsewhere("GET", "/api/snapshot")).status).toBe(200)

  await owner.json("DELETE", "/api/me/password", { current: PASSWORD })

  expect((await owner("GET", "/api/snapshot")).status).toBe(200)
  expect((await elsewhere("GET", "/api/snapshot")).status).toBe(401)
})
