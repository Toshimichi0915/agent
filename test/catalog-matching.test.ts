import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { expect, onTestFinished, test } from "vitest"

import { loadModelCatalog, lookupCatalogModel, parseModelCatalog } from "../src/daemon/llm/catalog.ts"
import { world } from "./helpers.ts"

test("catalog lookup disambiguates same-host providers by base URL path", () => {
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

  const paid = lookupCatalogModel(catalog, { name: "zai", api: "openai_chat", baseUrl: "https://api.z.ai/api/paas/v4" }, "glm-4.5")
  expect(paid?.usdPerMtok).toEqual({ input: 0.6, output: 2.2 })
})

test("catalog fallback for a custom proxy does not pick an unlisted reseller or coding-plan entry ahead of the canonical provider", () => {
  const catalog = parseModelCatalog({
    "302ai": {
      api: "https://api.302.ai/v1",
      models: {
        "gpt-5.4": { id: "gpt-5.4", cost: { input: 99, output: 199 }, limit: { context: 400_000 } },
        "claude-sonnet-4-6": { id: "claude-sonnet-4-6", cost: { input: 88, output: 188 }, limit: { context: 200_000 } },
      },
    },
    "alibaba-coding-plan": {
      api: "https://coding-intl.dashscope.aliyuncs.com/v1",
      models: {
        "qwen3-coder": { id: "qwen3-coder", cost: { input: 0, output: 0 }, limit: { context: 256_000 } },
      },
    },
    anthropic: {
      models: {
        "claude-sonnet-4-6": { id: "claude-sonnet-4-6", cost: { input: 3, output: 15 }, limit: { context: 200_000 } },
      },
    },
    openai: {
      models: {
        "gpt-5.4": { id: "gpt-5.4", cost: { input: 2.5, output: 10 }, limit: { context: 400_000 } },
      },
    },
    alibaba: {
      api: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
      models: {
        "qwen3-coder": { id: "qwen3-coder", cost: { input: 1, output: 4 }, limit: { context: 256_000 } },
      },
    },
  })!

  const gpt = lookupCatalogModel(catalog, { name: "my-proxy", api: "openai_chat", baseUrl: "http://127.0.0.1:4000/v1" }, "gpt-5.4")
  expect(gpt?.usdPerMtok).toEqual({ input: 2.5, output: 10 })

  const qwen = lookupCatalogModel(catalog, { name: "my-proxy", api: "openai_chat", baseUrl: "http://127.0.0.1:4000/v1" }, "qwen3-coder")
  expect(qwen?.usdPerMtok).toEqual({ input: 1, output: 4 })
})

test("catalog lookup fills missing price from the vendor entry when an aggregator entry only lists context length", () => {
  const catalog = parseModelCatalog({
    openrouter: {
      api: "https://openrouter.ai/api/v1",
      models: {
        "openai/gpt-5.4": { id: "openai/gpt-5.4", limit: { context: 400_000 } },
      },
    },
    openai: {
      models: {
        "gpt-5.4": { id: "gpt-5.4", cost: { input: 2.5, output: 10 }, limit: { context: 400_000 } },
      },
    },
  })!

  const found = lookupCatalogModel(catalog, { name: "openrouter", api: "openai_chat", baseUrl: "https://openrouter.ai/api/v1" }, "openai/gpt-5.4")
  expect(found).toEqual({ contextTokens: 400_000, usdPerMtok: { input: 2.5, output: 10 } })
})

test("loadModelCatalog does not start an outbound fetch when the caller signal is already aborted", async () => {
  const w = world()
  let hits = 0
  const server = createServer((_req, res) => {
    hits++
    res.writeHead(200, { "content-type": "application/json" }).end("{}")
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())))
  w.ctx.modelCatalogUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

  const abort = new AbortController()
  abort.abort(new Error("already cancelled"))
  await expect(loadModelCatalog(w.ctx, abort.signal)).rejects.toThrow(/already cancelled/)
  await new Promise((resolve) => setTimeout(resolve, 50))
  expect(hits).toBe(0)

  w.ctx.modelCatalogUrl = `data:application/json,${encodeURIComponent(JSON.stringify({ openai: { models: { "gpt-5.4": { cost: { input: 1, output: 2 } } } } }))}`
  expect(await loadModelCatalog(w.ctx)).toBeNull()
})
