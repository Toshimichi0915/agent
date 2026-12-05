import { expect, test } from "vitest"

import { initAdmin } from "../src/daemon/core/auth.ts"
import { client } from "./client.ts"
import { testContext } from "./helpers.ts"

test("adding a passkey on an IP console.base_url says passkeys can't work before asking for a fresh sign-in", async () => {
  const ctx = testContext()
  ctx.config.console.base_url = "http://127.0.0.1:7443"
  const root = await initAdmin(ctx, { username: "root", password: "correct horse battery" })
  const api = client(ctx, root)
  const headers = { origin: "http://127.0.0.1:7443", host: "127.0.0.1:7443" }
  ctx.db.run("UPDATE console_sessions SET created = ?", new Date(Date.now() - 11 * 60_000).toISOString())

  const res = await api("POST", "/api/me/passkeys/options", undefined, headers)
  // Today: 403 reauth_required ("sign out and sign in again first"); after doing that, the same button answers
  // 409 "Passkeys need the Console's address to be a host name", so the sign-out was for nothing.
  expect(res.status).toBe(409)
})
