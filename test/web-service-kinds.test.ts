import type { IncomingMessage, ServerResponse } from "node:http"
import { expect, test } from "vitest"

import { webSearch } from "../src/daemon/engine/web.ts"
import { listProviders, setProvider } from "../src/daemon/llm/index.ts"
import { engineWorld, say, serve, use } from "./engine-helpers.ts"

type Seen = { method: string; url: string; headers: IncomingMessage["headers"]; body: string }

async function record(ctx: Parameters<typeof serve>[0], handler: (seen: Seen, res: ServerResponse) => unknown) {
  const seen: Seen[] = []
  await serve(ctx, async (req, res) => {
    let body = ""
    for await (const chunk of req) body += chunk
    const entry = { method: req.method!, url: req.url!, headers: req.headers, body }
    seen.push(entry)
    await handler(entry, res)
  })
  return seen
}

const json = (res: ServerResponse, body: unknown, status = 200) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body))
const world = () => engineWorld([use(["web_search", { query: "vitest mocks" }]), say("done")])
const search = (w: ReturnType<typeof world>) => webSearch(w.ctx, "vitest mocks", new AbortController().signal)
const HOST = "http://151.101.1.1"

function mcpServer(tools: Record<string, (args: Record<string, unknown>) => { text: string; isError?: boolean }>) {
  return (s: Seen, res: ServerResponse) => {
    if (s.method !== "POST") return res.writeHead(405).end()
    const message = JSON.parse(s.body) as { id?: number; method: string; params: { name: string; arguments: Record<string, unknown> } }
    if (message.id === undefined) return res.writeHead(202).end()
    const reply = (result: unknown) => json(res, { jsonrpc: "2.0", id: message.id, result })
    if (message.method === "initialize")
      return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } })
    if (message.method === "tools/list") return reply({ tools: Object.keys(tools).map((name) => ({ name, inputSchema: { type: "object" } })) })
    const answer = tools[message.params.name]!(message.params.arguments)
    reply({ content: [{ type: "text", text: answer.text }], isError: answer.isError ?? false })
  }
}

test("a service that answers with a model lists the answer first, then its sources, using the model chosen for it", async () => {
  const w = world()
  setProvider(w.ctx, "search:openai", { apiKey: "sk-test", baseUrl: `${HOST}/v1` })
  const seen = await record(w.ctx, (_s, res) =>
    json(res, {
      output: [
        { type: "web_search_call", action: { sources: [{ url: "https://vitest.dev/guide/mocking", title: "Mocking" }] } },
        {
          type: "message",
          content: [{ type: "output_text", text: "Use vi.mock.", annotations: [{ type: "url_citation", url: "https://vitest.dev/api/vi", title: "Vi" }] }],
        },
      ],
    }),
  )

  expect(await search(w)).toBe("Use vi.mock.\n\nSources:\n1. Vi\n   https://vitest.dev/api/vi\n2. Mocking\n   https://vitest.dev/guide/mocking")
  expect(seen[0]!.url).toBe("/v1/responses")
  expect(JSON.parse(seen[0]!.body)).toMatchObject({ model: "gpt-6-luna", tools: [{ type: "web_search" }], store: false })

  setProvider(w.ctx, "search:openai", { options: { model: "gpt-6" } })
  await search(w)
  expect(JSON.parse(seen[1]!.body)).toMatchObject({ model: "gpt-6" })
})

test("service settings are checked, kept across edits, and a required one must be given", async () => {
  const w = world()
  expect(() => setProvider(w.ctx, "search:cloudflare", { apiKey: "cf-token" })).toThrow("Enter the Account ID for Cloudflare Web Search.")
  expect(() => setProvider(w.ctx, "search:cloudflare", { apiKey: "cf-token", options: { account: "abc", backend: "google" } })).toThrow(
    "Search backend must be one of ceramic, exa, linkup.",
  )
  expect(() => setProvider(w.ctx, "search:brave", { apiKey: "BSA", options: { model: "x" } })).toThrow('Brave Search has no setting named "model".')
  expect(() => setProvider(w.ctx, "search:duckduckgo", { apiKey: "secret" })).toThrow("DuckDuckGo (no key) doesn't use an API key. Leave it empty.")

  setProvider(w.ctx, "search:cloudflare", { apiKey: "cf-token", baseUrl: HOST, options: { account: "acct 1", backend: "exa" } })
  setProvider(w.ctx, "search:cloudflare", { options: { backend: "" } })
  expect(listProviders(w.ctx).find((p) => p.name === "search:cloudflare")).toMatchObject({ options: { account: "acct 1" }, hasKey: true })

  const seen = await record(w.ctx, (_s, res) =>
    json(res, { success: true, result: { items: [{ title: "Vitest", url: "https://vitest.dev/", description: "Testing" }] } }),
  )
  expect(await search(w)).toBe("1. Vitest\n   https://vitest.dev/\n   Testing")
  expect(seen[0]!.url).toBe("/client/v4/accounts/acct%201/ai/websearch/")
  expect(JSON.parse(seen[0]!.body)).toMatchObject({ provider: "ceramic", options: { gateway: { id: "default" } } })
})

test("services reached over MCP search without a key, and an error they report reaches neither the model nor the person", async () => {
  const w = world()
  setProvider(w.ctx, "search:exa_mcp", { baseUrl: HOST })
  setProvider(w.ctx, "search:parallel_mcp", { apiKey: "", baseUrl: HOST })
  let exaFails = true
  const seen = await record(
    w.ctx,
    mcpServer({
      web_search_exa: () =>
        exaFails
          ? { text: "Rate limited for 1.2.3.4", isError: true }
          : { text: "Title: Vitest\nURL: https://vitest.dev/\nText: Next generation testing\n---" },
      web_search: (args) => ({
        text: JSON.stringify({ results: [{ title: "Mocking", url: "https://vitest.dev/guide/mocking", excerpts: [`About ${String(args.objective)}`] }] }),
      }),
    }),
  )

  const failedOver = await search(w)
  expect(failedOver).toBe(
    "[Exa (free, no key) failed: it reported an error. These results are from Parallel (free, no key).]\n1. Mocking\n   https://vitest.dev/guide/mocking\n   About vitest mocks",
  )
  expect(failedOver).not.toContain("1.2.3.4")
  expect(seen.find((s) => s.url.startsWith("/mcp?tools=web_search_exa"))).toBeTruthy()

  exaFails = false
  expect(await search(w)).toBe("1. Vitest\n   https://vitest.dev/\n   Next generation testing")
})

test("DuckDuckGo's results page is read without ads, and a bot check pauses it instead of being searched again", async () => {
  const w = world()
  setProvider(w.ctx, "search:duckduckgo", { baseUrl: `${HOST}/ddg-a` })
  let page = `<div class="result result--ad"><a class="result__a" href="https://ads.example/">Ad</a></div>
    <div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fvitest.dev%2F">Vitest &amp; friends</a><a class="result__snippet">Next generation testing</a></div>`
  const seen = await record(w.ctx, (_s, res) => res.writeHead(200, { "content-type": "text/html" }).end(page))

  expect(await search(w)).toBe("1. Vitest & friends\n   https://vitest.dev/\n   Next generation testing")
  expect(seen[0]!.url).toBe("/ddg-a/html/?q=vitest+mocks")

  setProvider(w.ctx, "search:duckduckgo", { baseUrl: `${HOST}/ddg-b` })
  page = `<form id="challenge-form"></form>`
  await expect(search(w)).rejects.toThrow("DuckDuckGo (no key) failed: it asked for a bot check, so hortus pauses it for a while")
  await expect(search(w)).rejects.toThrow("it asked for a bot check recently")
  expect(seen).toHaveLength(2)
})

test("Tabstack's streamed research report becomes the answer, and its cited pages the sources", async () => {
  const w = world()
  setProvider(w.ctx, "search:tabstack", { apiKey: "tab-key", baseUrl: HOST })
  const report = {
    report: "Vitest mocks modules with vi.mock.",
    metadata: { citedPages: [{ title: "Mocking", url: "https://vitest.dev/guide/mocking", claims: ["vi.mock", "is hoisted"] }] },
  }
  const seen = await record(w.ctx, (_s, res) =>
    res
      .writeHead(200, { "content-type": "text/event-stream" })
      .end(`event: progress\ndata: {"step":1}\n\nevent: complete\ndata: ${JSON.stringify(report)}\n\n`),
  )
  expect(await search(w)).toBe("Vitest mocks modules with vi.mock.\n\nSources:\n1. Mocking\n   https://vitest.dev/guide/mocking\n   vi.mock is hoisted")
  expect(JSON.parse(seen[0]!.body)).toEqual({ query: "vitest mocks", mode: "fast" })
})

test("services that only read pages are never asked to search, and Jina without a key only reads pages", async () => {
  const w = world()
  setProvider(w.ctx, "search:crawl4ai", { baseUrl: HOST })
  expect(() => setProvider(w.ctx, "search:jina", { apiKey: "" })).toThrow(
    "Without an API key, Jina only reads pages. Turn on page reading or enter an API key.",
  )
  setProvider(w.ctx, "search:jina", { apiKey: "", readPages: true })
  expect(listProviders(w.ctx).find((p) => p.name === "search:crawl4ai")).toMatchObject({ readPages: true })
  const seen = await record(w.ctx, (_s, res) => res.writeHead(500).end())
  await expect(search(w)).rejects.toThrow("Web search is not set up.")
  expect(seen).toHaveLength(0)
})

test("a stored key can be removed from a service that works without one, but not from one that needs it", () => {
  const w = world()
  setProvider(w.ctx, "search:keenable", { apiKey: "keen-key" })
  setProvider(w.ctx, "search:keenable", { clearKey: true })
  expect(listProviders(w.ctx).find((p) => p.name === "search:keenable")).toMatchObject({ hasKey: false })
  setProvider(w.ctx, "search:brave", { apiKey: "BSA" })
  expect(() => setProvider(w.ctx, "search:brave", { clearKey: true })).toThrow(
    "Brave Search needs an API key, so the stored one can't be removed. Enter a new key instead.",
  )
})
