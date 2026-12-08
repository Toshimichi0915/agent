import { expect, test } from "vitest"

import { createInvite } from "../src/daemon/core/users.ts"
import { client } from "./client.ts"
import { world } from "./helpers.ts"

test("an invite code re-typed in capitals or without its dashes is still accepted", async () => {
  const { ctx, root } = world()
  const first = createInvite(ctx, root, { role: "member", days: 7 })
  const second = createInvite(ctx, root, { role: "member", days: 7 })
  const api = client(ctx)
  expect((await api("POST", "/api/auth/enroll", { code: first.code.toUpperCase(), username: "dave", password: "a-long-enough-password" })).status).toBe(200)
  expect(
    (await client(ctx)("POST", "/api/auth/enroll", { code: second.code.replaceAll("-", ""), username: "erin", password: "a-long-enough-password" })).status,
  ).toBe(200)
})
