import { expect, test } from "vitest"

import { client } from "./client.ts"
import { world } from "./helpers.ts"

test("a connector URL carrying a user name and password is refused when it is saved", async () => {
  const { ctx, alice } = world()
  const url = "https://bot:s3cr3t-token@mcp.example.com/mcp"
  expect(() => new Request(url)).toThrow(/credentials/)
  const res = await client(ctx, alice)("POST", "/api/mcp-servers", {
    scope: `user:${alice.id}`,
    name: "tracker",
    confidentiality: "PRIVATE",
    url,
    headers: [],
  })
  expect(res.status).toBe(400)
})
