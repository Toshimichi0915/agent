import { expect, test } from "vitest"

import { client } from "./client.ts"
import { testContext } from "./helpers.ts"

test("password attempts from one IPv6 /64 share the per-IP limit instead of getting 30 fresh Argon2 checks per address", async () => {
  const ctx = testContext()
  ctx.config.console.trust_proxy = true
  const api = client(ctx)
  const statuses: number[] = []
  for (let i = 0; i < 31; i++) {
    const res = await api(
      "POST",
      "/api/auth/login",
      { username: `nobody${i}`, password: "wrong-password" },
      { "x-forwarded-for": `2001:db8:1:2::${(i + 1).toString(16)}` },
    )
    statuses.push(res.status)
  }
  expect(statuses.at(-1)).toBe(429)
})
