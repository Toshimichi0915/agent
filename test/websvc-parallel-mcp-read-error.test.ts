import { expect, test } from "vitest"

import { ADAPTERS, type ServiceTools } from "../src/daemon/engine/web-services.ts"

test("Parallel's free page reader answering without a result is not passed on as the page's text", async () => {
  const answer = JSON.stringify({
    results: [],
    errors: [{ url: "https://example.com/", error_type: "fetch_error", content: "Upstream answered 403 Forbidden" }],
  })
  const tools = { mcp: async () => answer, settings: { base: "https://search.parallel.ai", key: "", options: {} } } as unknown as ServiceTools
  expect(await ADAPTERS.parallel_mcp.read!(tools, "https://example.com/")).toBeNull()
})
