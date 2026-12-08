import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { expect, onTestFinished, test } from "vitest"

import type { ModelPrice } from "../src/shared/model.ts"
import { client } from "./client.ts"
import { world } from "./helpers.ts"

async function modelsEndpoint(data: unknown[]) {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data }))
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  onTestFinished(() => {
    server.closeAllConnections()
    server.close()
  })
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

test("tiered remote pricing prefers an untiered/null-threshold base tier over a long-context surcharge tier and ignores surcharge-only or unpriced tiers", async () => {
  const w = world()
  const admin = client(w.ctx, w.root)
  const url = await modelsEndpoint([
    {
      id: "requesty/null-base-tier",
      pricing: [
        { prompt_tokens_threshold: null, input_price: 0.000003, output_price: 0.000015, cached_price: 0.0000003, caching_5m_price: 0.00000375 },
        { prompt_tokens_threshold: 200000, input_price: 0.000006, output_price: 0.0000225, cached_price: 0.0000006, caching_5m_price: 0.0000075 },
      ],
    },
    {
      id: "requesty/omitted-base-tier",
      pricing: [
        { input_price: 0.000002, output_price: 0.000008, cached_price: 0.0000002, caching_price: 0.0000025 },
        { prompt_tokens_threshold: 128000, input_price: 0.000004, output_price: 0.000016, cached_price: 0.0000004, caching_price: 0.000005 },
      ],
    },
    {
      id: "requesty/unpriced-first-tier",
      pricing: [
        { prompt_tokens_threshold: 0, input_price: null, output_price: null },
        { prompt_tokens_threshold: 0, input_price: 0.000003, output_price: 0.000015, cached_price: 0.0000003 },
      ],
    },
    {
      id: "requesty/surcharge-only",
      pricing: [{ prompt_tokens_threshold: 200000, input_price: 0.000006, output_price: 0.0000225 }],
    },
  ])

  await admin.json("POST", "/api/admin/providers", { name: "requesty", api: "openai_chat", apiKey: "sk-req", baseUrl: url })
  const listed = await admin.json<{ models: { id: string; usdPerMtok?: ModelPrice }[] }>("GET", "/api/admin/providers/requesty/models")

  expect(listed.models).toEqual([
    { id: "requesty/null-base-tier", usdPerMtok: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 }, priceSource: "provider" },
    { id: "requesty/omitted-base-tier", usdPerMtok: { input: 2, output: 8, cacheRead: 0.2, cacheWrite: 2.5 }, priceSource: "provider" },
    { id: "requesty/surcharge-only" },
    { id: "requesty/unpriced-first-tier", usdPerMtok: { input: 3, output: 15, cacheRead: 0.3 }, priceSource: "provider" },
  ])
})
