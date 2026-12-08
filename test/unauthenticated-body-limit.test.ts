import { expect, test } from "vitest"

import { client } from "./client.ts"
import { testContext } from "./helpers.ts"

test("an anonymous sign-in request with a huge body is refused before it is buffered and parsed", async () => {
  const ctx = testContext()
  const res = await client(ctx)("POST", "/api/auth/login", { username: "root", password: "x".repeat(32 * 1024 * 1024) })
  expect(res.status).toBe(413)
})
