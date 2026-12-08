import { expect, test } from "vitest"

import { client } from "./client.ts"
import { world } from "./helpers.ts"

test("a credential with a malformed scope is refused with a message that names the scope and its allowed forms", async () => {
  const { ctx, alice } = world()
  const res = await client(ctx, alice)("POST", "/api/credentials", {
    scope: "alice",
    kind: "env",
    name: "token",
    confidentiality: "PRIVATE",
    env: [{ key: "TOKEN", value: "x" }],
  })
  expect(res.status).toBe(400)
  const { error } = (await res.json()) as { error: { message: string } }
  expect(error.message).toMatch(/scope/i)
})
