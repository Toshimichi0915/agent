import { expect, test } from "vitest"

import { ADAPTERS, type ServiceTools } from "../src/daemon/engine/web-services.ts"

test("Exa's free service results given as text blocks keep only web addresses, as for every other service", async () => {
  const text =
    "Title: Click me\nURL: javascript:alert(1)\nText: x\n---\nTitle: No address\nText: y\n---\nTitle: Vitest\nURL: https://vitest.dev/\nText: testing"
  const tools = { mcp: async () => text, settings: { base: "https://mcp.exa.ai", key: "", options: {} } } as unknown as ServiceTools
  const { hits } = await ADAPTERS.exa_mcp.search!(tools, "vitest", 10)
  expect(hits.map((hit) => hit.url)).toEqual(["https://vitest.dev/"])
})
