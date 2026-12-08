import { expect, test } from "vitest"

import { ADAPTERS, type ServiceRequest, type ServiceTools } from "../src/daemon/engine/web-services.ts"

test("Tabstack's balanced research, which can take minutes, gets the longer deadline pi-web-access gives it", async () => {
  let sent: ServiceRequest | undefined
  const complete = JSON.stringify({ report: "Done.", metadata: { citedPages: [] } })
  const tools = {
    call: async (request: ServiceRequest) => {
      sent = request
      return `event: complete\ndata: ${complete}\n\n`
    },
    settings: { base: "https://api.tabstack.ai", key: "k", options: { mode: "balanced" } },
  } as unknown as ServiceTools
  await ADAPTERS.tabstack.search!(tools, "vitest mocks", 10)
  expect(sent!.timeoutMs).toBeGreaterThanOrEqual(300_000)
})
