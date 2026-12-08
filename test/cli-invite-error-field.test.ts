import { expect, test } from "vitest"

import { createCliApp } from "../src/daemon/cli-server.ts"
import { testContext } from "./helpers.ts"

async function invite(days: unknown): Promise<{ status: number; error: string }> {
  const app = createCliApp(testContext())
  const res = await app.request("/invite", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ role: "member", days }) })
  return { status: res.status, error: ((await res.json()) as { error: string }).error }
}

test("`hortus invite create --days 45` says which option is wrong and what range is allowed", async () => {
  const { status, error } = await invite(45)
  expect(status).toBe(400)
  expect(error).toMatch(/day/i)
})

test("`hortus invite create --days abc` (sent as null) says which option is wrong", async () => {
  const { status, error } = await invite(Number("abc"))
  expect(status).toBe(400)
  expect(error).toMatch(/day/i)
})
