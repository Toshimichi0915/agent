import { expect, test } from "vitest"

import { client } from "./client.ts"
import { addUser, testContext } from "./helpers.ts"

test("an active Console session's cookie is renewed so it only expires after 30 idle days, like the server-side session", async () => {
  const ctx = testContext()
  const user = addUser(ctx, "dave")
  const api = client(ctx, user)
  ctx.db.run(
    "UPDATE console_sessions SET created = ?, last_seen = ? WHERE user_id = ?",
    new Date(Date.now() - 29 * 86_400_000).toISOString(),
    new Date(Date.now() - 86_400_000).toISOString(),
    user.id,
  )
  const res = await api("GET", "/api/snapshot")
  expect(res.status).toBe(200)
  expect(res.headers.get("set-cookie") ?? "").toMatch(/Max-Age=2592000/)
})
