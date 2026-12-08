import type { ServerResponse } from "node:http"
import { expect, test } from "vitest"

import { webSearch } from "../src/daemon/engine/web.ts"
import { setProvider } from "../src/daemon/llm/index.ts"
import { engineWorld, say, serve, use } from "./engine-helpers.ts"

const json = (res: ServerResponse, body: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body))

test("an echoed API key that straddles the answer's length limit is hidden before the answer is cut", async () => {
  const w = engineWorld([use(["web_search", { query: "vitest mocks" }]), say("done")])
  setProvider(w.ctx, "search:baizhi", { apiKey: "bz-secret-key-123", baseUrl: "http://151.101.1.1" })
  await serve(w.ctx, async (req, res) => {
    let raw = ""
    for await (const chunk of req) raw += chunk
    if (req.method !== "POST") return res.writeHead(405).end()
    const message = JSON.parse(raw) as { id?: number; method: string }
    if (message.id === undefined) return res.writeHead(202).end()
    const reply = (result: unknown) => json(res, { jsonrpc: "2.0", id: message.id, result })
    if (message.method === "initialize")
      return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } })
    reply({ content: [{ type: "text", text: `${"x".repeat(5990)}bz-secret-key-123 and more` }] })
  })

  const output = await webSearch(w.ctx, "vitest mocks", new AbortController().signal)
  expect(output).not.toContain("bz-secret")
})
