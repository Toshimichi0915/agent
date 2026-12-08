import { expect, test } from "vitest"

import { client, ORIGIN } from "./client.ts"
import { world } from "./helpers.ts"

test("a JSON body sent without Content-Type: application/json is not reported as a missing field", async () => {
  const { ctx, root } = world()
  const res = await client(ctx, root).raw("/api/groups", {
    method: "POST",
    headers: { origin: ORIGIN, host: "localhost:7443", "x-hortus": "1" },
    body: JSON.stringify({ name: "ops" }),
  })
  const message = ((await res.json()) as { error: { message: string } }).error.message
  // Today: 400 "name: Invalid input: expected string, received undefined" although the body has a name.
  expect(message).toMatch(/content-type|json/i)
})

test("a System Admin who is not a member gets the same answer when turning on a resource as when changing other Workspace Admin settings", async () => {
  const { ctx, root, teamWs } = world()
  const asRoot = client(ctx, root)
  const settings = await asRoot("PATCH", `/api/workspaces/${teamWs}`, { dailyUsd: 5 })
  expect(settings.status).toBe(403)
  // The workspace is listed in root's snapshot, yet enabling something on it answers "Workspace was not found."
  const enable = await asRoot("PUT", `/api/workspaces/${teamWs}/resources/credential/cred_whatever`)
  expect(enable.status).toBe(403)
})

test("a sign-in refused because the Host header does not match console.base_url says so", async () => {
  // Typical reverse-proxy setup (nginx's default `Host: $proxy_host`): the browser is same-origin, only Host differs.
  const { ctx } = world()
  const res = await client(ctx)("POST", "/api/auth/login", { username: "root", password: "whatever-password" }, { host: "127.0.0.1:7443" })
  expect(res.status).toBe(403)
  const message = ((await res.json()) as { error: { message: string } }).error.message
  // Today: "Cross-site request blocked." for every one of the four checks (Origin, Host, Sec-Fetch-Site, X-Hortus).
  expect(message).toMatch(/host|base_url/i)
})
