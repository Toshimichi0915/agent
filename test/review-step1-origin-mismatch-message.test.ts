import { expect, test } from "vitest"

import { client } from "./client.ts"
import { world } from "./helpers.ts"

test("signing in from a Console opened at another address than console.base_url says so instead of 'Cross-site request blocked.'", async () => {
  // hortusd prints "listening on http://127.0.0.1:7443" (the default listen address) and serves the Console there,
  // but console.base_url defaults to http://localhost:7443. A browser that opened http://127.0.0.1:7443 sends a
  // same-origin request whose Origin and Host are 127.0.0.1:7443. The same happens behind a reverse proxy when
  // console.base_url was left at its default.
  const { ctx } = world()
  const res = await client(ctx)(
    "POST",
    "/api/auth/login",
    { username: "root", password: "whatever-password" },
    { origin: "http://127.0.0.1:7443", host: "127.0.0.1:7443", "sec-fetch-site": "same-origin" },
  )
  expect(res.status).toBe(403)
  const message = ((await res.json()) as { error: { message: string } }).error.message
  expect(message).toMatch(/base_url|localhost:7443/i)
})
