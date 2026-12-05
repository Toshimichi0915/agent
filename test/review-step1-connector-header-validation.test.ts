import { expect, test } from "vitest"

import { client } from "./client.ts"
import { world } from "./helpers.ts"

const connector = (alice: { id: string }, header: { name: string; value: string }) => ({
  scope: `user:${alice.id}`,
  name: "tracker",
  confidentiality: "PRIVATE",
  url: "https://mcp.example.com/mcp",
  headers: [{ ...header, secret: true }],
})

test("a connector header whose name HTTP cannot carry is refused when it is saved", async () => {
  const { ctx, alice } = world()
  expect(() => new Headers({ "Authorization:": "Bearer abc" })).toThrow()
  const res = await client(ctx, alice)("POST", "/api/mcp-servers", connector(alice, { name: "Authorization:", value: "Bearer abc" }))
  expect(res.status).toBe(400)
})

test("a connector header value with characters HTTP cannot carry is refused when it is saved", async () => {
  const { ctx, alice } = world()
  const pasted = "Bearer “token-from-the-docs”"
  expect(() => new Headers({ Authorization: pasted })).toThrow()
  const res = await client(ctx, alice)("POST", "/api/mcp-servers", connector(alice, { name: "Authorization", value: pasted }))
  expect(res.status).toBe(400)
})
