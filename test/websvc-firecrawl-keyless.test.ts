import { expect, test } from "vitest"

import { setProvider } from "../src/daemon/llm/index.ts"
import { engineWorld, say } from "./engine-helpers.ts"

test("Firecrawl without an API key is refused unless it points at a self-hosted server", () => {
  const w = engineWorld([say("done")])
  expect(() => setProvider(w.ctx, "search:firecrawl", { apiKey: "" })).toThrow(/API key/)
})
