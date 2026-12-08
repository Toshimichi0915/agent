import { expect, test } from "vitest"

import { ADAPTERS, type ServiceTools } from "../src/daemon/engine/web-services.ts"

test("Jina Reader's JSON error answer is not taken as the page's text", async () => {
  const answer = JSON.stringify({ code: 451, name: "SecurityCompromiseError", readableMessage: "SecurityCompromiseError: Domain blocked" })
  const tools = { call: async () => answer, settings: { base: "", key: "", options: {} } } as unknown as ServiceTools
  expect(await ADAPTERS.jina.read!(tools, "https://example.com/")).toBeNull()
})
