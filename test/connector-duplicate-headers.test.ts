import { expect, test } from "vitest"

import { client } from "./client.ts"
import { world } from "./helpers.ts"

test("a connector listing the same header twice is refused, as an env credential listing a variable twice is", async () => {
  const { ctx, alice } = world()
  const headers = [
    { name: "Authorization", value: "Bearer old-token-1234", secret: true },
    { name: "authorization", value: "Bearer new-token-5678", secret: true },
  ]
  expect(new Headers(Object.fromEntries(headers.map((h) => [h.name, h.value]))).get("authorization")).toBe("Bearer old-token-1234, Bearer new-token-5678")
  const res = await client(ctx, alice)("POST", "/api/mcp-servers", {
    scope: `user:${alice.id}`,
    name: "tracker",
    confidentiality: "PRIVATE",
    url: "https://mcp.example.com/mcp",
    headers,
  })
  expect(res.status).toBe(400)
})
