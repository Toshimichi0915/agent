import { expect, test } from "vitest"

import { client } from "./client.ts"
import { world } from "./helpers.ts"

test("a Workspace Admin who picks PUBLIC for a group credential is told that only a System Admin can do that", async () => {
  const { ctx, alice, team } = world()
  const res = await client(ctx, alice)("POST", "/api/credentials", {
    scope: `group:${team}`,
    kind: "env",
    name: "deploy",
    confidentiality: "PUBLIC",
    env: [{ key: "TOKEN", value: "secret-value" }],
  })
  expect(res.status).toBe(403)
  expect(((await res.json()) as { error: { message: string } }).error.message).toMatch(/System Admin/)
})
