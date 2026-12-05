import { expect, test } from "vitest"

import { ADAPTERS, type ServiceTools } from "../src/daemon/engine/web-services.ts"

test("a Z.ai answer that is not a result list counts as a failure instead of an empty result list", async () => {
  const tools = {
    mcp: async () => "Insufficient balance or no resource package. Please recharge.",
    settings: { base: "", key: "k", options: { region: "global" } },
  } as unknown as ServiceTools
  await expect(ADAPTERS.zai.search!(tools, "vitest mocks", 10)).rejects.toThrow()
})
