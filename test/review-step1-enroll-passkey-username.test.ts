import { expect, test } from "vitest"

import { initAdmin } from "../src/daemon/core/auth.ts"
import { createInvite } from "../src/daemon/core/users.ts"
import { VirtualAuthenticator } from "./authenticator.ts"
import { client, ORIGIN } from "./client.ts"
import { testContext } from "./helpers.ts"

test("a passkey registered under one username cannot be enrolled as an account with another username", async () => {
  const ctx = testContext()
  const root = await initAdmin(ctx, { username: "root", password: "correct horse battery" })
  const invite = createInvite(ctx, root, { role: "member", days: 7 })
  const api = client(ctx)
  const registration = await api.json("POST", "/api/auth/enroll/passkey-options", { code: invite.code, username: "pat" })
  expect(registration.options.user.name).toBe("pat")
  const res = await api("POST", "/api/auth/enroll", {
    code: invite.code,
    username: "zed",
    passkey: { ceremonyId: registration.ceremonyId, response: new VirtualAuthenticator(ORIGIN).create(registration.options) },
  })
  expect(res.status).toBe(400)
  expect(ctx.db.get("SELECT 1 FROM users WHERE username = 'zed'")).toBeUndefined()
})
