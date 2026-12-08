import { expect, test } from "vitest"

import { client } from "./client.ts"
import { addUser, testContext } from "./helpers.ts"

test("one signed-in member can't exhaust the global passkey ceremony cap and lock everyone out of passkey sign-in", async () => {
  const ctx = testContext()
  const mallory = client(ctx, addUser(ctx, "mallory"))
  for (let i = 0; i < 10_000; i++) await mallory("POST", "/api/me/passkeys/options")
  const stranger = await client(ctx)("POST", "/api/auth/passkey/options")
  expect(stranger.status).toBe(200)
}, 120_000)
