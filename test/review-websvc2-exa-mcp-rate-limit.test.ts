import type { ServerResponse } from "node:http"
import { expect, test } from "vitest"

import { webSearch } from "../src/daemon/engine/web.ts"
import { setProvider } from "../src/daemon/llm/index.ts"
import { engineWorld, say, serve, use } from "./engine-helpers.ts"

const json = (res: ServerResponse, body: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body))

test("Exa's free service answering a rate limit with a 200 and its rate-limited flag moves on to the next service", async () => {
  const w = engineWorld([use(["web_search", { query: "vitest mocks" }]), say("done")])
  setProvider(w.ctx, "search:exa_mcp", { baseUrl: "http://151.101.1.1" })
  setProvider(w.ctx, "search:parallel_mcp", { apiKey: "", baseUrl: "http://151.101.1.1" })
  await serve(w.ctx, async (req, res) => {
    let raw = ""
    for await (const chunk of req) raw += chunk
    if (req.method !== "POST") return res.writeHead(405).end()
    const message = JSON.parse(raw) as { id?: number; method: string; params: { name: string } }
    if (message.id === undefined) return res.writeHead(202).end()
    const reply = (result: unknown) => json(res, { jsonrpc: "2.0", id: message.id, result })
    if (message.method === "initialize")
      return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } })
    if (message.params.name === "web_search_exa") {
      return reply({
        content: [{ type: "text", text: "You have hit the free rate limit. Try again later." }],
        isError: false,
        _meta: { "ai.exa/rateLimited": true },
      })
    }
    reply({
      content: [{ type: "text", text: JSON.stringify({ results: [{ title: "Mocking", url: "https://vitest.dev/guide/mocking", excerpts: ["vi.mock"] }] }) }],
    })
  })

  const output = await webSearch(w.ctx, "vitest mocks", new AbortController().signal)
  expect(output).toContain("Exa (free, no key) failed")
  expect(output).toContain("https://vitest.dev/guide/mocking")
})
