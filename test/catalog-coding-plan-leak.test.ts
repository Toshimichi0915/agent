import { expect, test } from "vitest"

import { lookupCatalogModel, parseModelCatalog } from "../src/daemon/llm/catalog.ts"

test("catalog prefix matching does not let a longer coding-plan subpath override a regular provider on the same host", () => {
  const catalog = parseModelCatalog({
    "zai-coding-plan": {
      api: "https://api.z.ai/api/coding/paas/v4",
      models: {
        "glm-4.5": { id: "glm-4.5", cost: { input: 0, output: 0 }, limit: { context: 128_000 } },
      },
    },
    zai: {
      api: "https://api.z.ai/api/paas/v4",
      models: {
        "glm-4.5": { id: "glm-4.5", cost: { input: 0.6, output: 2.2 }, limit: { context: 128_000 } },
      },
    },
  })!

  const found = lookupCatalogModel(catalog, { name: "zai", api: "anthropic", baseUrl: "https://api.z.ai/api" }, "glm-4.5")
  expect(found?.usdPerMtok).toEqual({ input: 0.6, output: 2.2 })
})

test("catalog fallback for a custom proxy does not backfill $0 pricing from a coding-plan subscription provider", () => {
  const catalog = parseModelCatalog({
    "zai-coding-plan": {
      api: "https://api.z.ai/api/coding/paas/v4",
      models: {
        "glm-5": { id: "glm-5", cost: { input: 0, output: 0 }, limit: { context: 128_000 } },
      },
    },
    zai: {
      api: "https://api.z.ai/api/paas/v4",
      models: {
        "glm-5": { id: "glm-5", limit: { context: 128_000 } },
      },
    },
  })!

  const found = lookupCatalogModel(catalog, { name: "my-proxy", api: "openai_chat", baseUrl: "http://127.0.0.1:4000/v1" }, "glm-5")
  expect(found).toEqual({ contextTokens: 128_000 })
})
