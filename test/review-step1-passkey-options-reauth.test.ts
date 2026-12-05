import { expect, test } from "vitest"

import { initAdmin } from "../src/daemon/core/auth.ts"
import { client } from "./client.ts"
import { testContext } from "./helpers.ts"

test("a stale Console session is told to sign in again before the authenticator is asked to create a passkey", async () => {
  const ctx = testContext()
  const root = await initAdmin(ctx, { username: "root", password: "correct horse battery" })
  const api = client(ctx, root)
  ctx.db.run("UPDATE console_sessions SET created = ?", new Date(Date.now() - 11 * 60_000).toISOString())

  const res = await api("POST", "/api/me/passkeys/options")
  expect(res.status).toBe(403)
  expect(((await res.json()) as { error: { code: string } }).error.code).toBe("reauth_required")
})
