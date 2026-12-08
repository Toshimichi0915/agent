import { expect, test } from "vitest"

import { createCliApp } from "../src/daemon/cli-server.ts"
import { testContext } from "./helpers.ts"

async function provider(body: object): Promise<{ status: number; error: string }> {
  const app = createCliApp(testContext())
  const res = await app.request("/provider", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "anthropic", ...body }),
  })
  return { status: res.status, error: ((await res.json()) as { error: string }).error }
}

test("`hortus provider set anthropic --base-url not-a-url` names the option the operator actually typed", async () => {
  const { status, error } = await provider({ apiKey: "sk-test", baseUrl: "not-a-url" })
  expect(status).toBe(400)
  expect(error).toContain("--base-url")
})

test("an empty API key typed at the prompt is not blamed on a non-existent `--apiKey` option", async () => {
  const { status, error } = await provider({ apiKey: "" })
  expect(status).toBe(400)
  expect(error).not.toContain("--apiKey")
})
