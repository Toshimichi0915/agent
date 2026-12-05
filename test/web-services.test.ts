import type { IncomingMessage, ServerResponse } from "node:http"
import { expect, test } from "vitest"

import { webFetch } from "../src/daemon/engine/web.ts"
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
const firstResult = async (w: ReturnType<typeof engineWorld>, id: string) =>
  (await w.events(id)).find((e) => e.kind === "tool_result") as { output: string; isError: boolean }
const searching = () => engineWorld([use(["web_search", { query: "vitest mocks" }]), say("done")])

test("web_search sends the query to the stored service in its own format and lists title, address and snippet", async () => {
  const w = searching()
  setProvider(w.ctx, "search:tavily", { apiKey: "tvly-secret", baseUrl: "http://151.101.1.1" })
  const seen = await record(w.ctx, (_s, res) =>
    json(res, { results: [{ title: "Mocking <b>guide</b>", url: "https://vitest.dev/guide/mocking", content: "How to   mock\nmodules." }] }),
  )
  const id = await w.start({ text: "look it up" })

  expect(seen).toMatchObject([{ method: "POST", url: "/search", headers: { authorization: "Bearer tvly-secret" } }])
  expect(JSON.parse(seen[0]!.body)).toMatchObject({ query: "vitest mocks", max_results: 10 })
  expect((await firstResult(w, id)).output).toBe("1. Mocking guide\n   https://vitest.dev/guide/mocking\n   How to mock modules.")
})

test("web_search moves on to the next stored service when one fails, says so, and never shows the failed service's key", async () => {
  const w = searching()
  setProvider(w.ctx, "search:serpapi", { apiKey: "serp-secret-key", baseUrl: "http://151.101.1.1" })
  setProvider(w.ctx, "search:searxng", { baseUrl: "http://151.101.1.1/searx" })
  const seen = await record(w.ctx, (s, res) =>
    s.url.startsWith("/search.json")
      ? json(res, { error: "Invalid API key serp-secret-key" })
      : json(res, { results: [{ title: "Vitest", url: "https://vitest.dev/", content: "Next generation testing" }] }),
  )
  const id = await w.start({ text: "look it up" })

  expect(seen.map((s) => s.url.split("?")[0])).toEqual(["/search.json", "/searx/search"])
  expect(new URL(seen[1]!.url, "http://x").searchParams.get("format")).toBe("json")
  const { output } = await firstResult(w, id)
  expect(output).toBe(
    "[SerpApi (Google) failed: it reported an error. These results are from SearXNG.]\n1. Vitest\n   https://vitest.dev/\n   Next generation testing",
  )
})

test("web_search reports every service's failure when none of them answers", async () => {
  const w = searching()
  setProvider(w.ctx, "search:brave", { apiKey: "BSA-key", baseUrl: "http://151.101.1.1" })
  setProvider(w.ctx, "search:serper", { apiKey: "serper-key", baseUrl: "http://151.101.1.1" })
  await record(w.ctx, (_s, res) => res.writeHead(429).end())
  const id = await w.start({ text: "look it up" })

  expect(await firstResult(w, id)).toMatchObject({
    isError: true,
    output: expect.stringContaining("Brave Search failed: it answered 429; Serper (Google) failed: it answered 429"),
  })
})

test("web_search without any stored service tells the person how to add one", async () => {
  const w = searching()
  const id = await w.start({ text: "look it up" })
  expect(await firstResult(w, id)).toMatchObject({ isError: true, output: expect.stringContaining("add a web search service under Settings") })
})

test("web search services check their key, base URL and page reading when they are stored, and a self-hosted one forgets its key when its address moves", () => {
  const w = searching()
  expect(() => setProvider(w.ctx, "search:searxng", {})).toThrow(/Enter its base URL/)
  expect(() => setProvider(w.ctx, "search:tavily", {})).toThrow(/can't be empty/)
  expect(() => setProvider(w.ctx, "search:jina", { apiKey: "jina_x", baseUrl: "http://151.101.1.1" })).toThrow(/Leave the base URL empty/)
  expect(() => setProvider(w.ctx, "search:brave", { apiKey: "BSA", readPages: true })).toThrow(/can't read pages/)
  expect(() => setProvider(w.ctx, "search:nope", { apiKey: "x" })).toThrow(/Invalid provider name/)

  setProvider(w.ctx, "search:exa", { apiKey: "exa-key", readPages: true })
  setProvider(w.ctx, "search:exa", { apiKey: "" })
  expect(listProviders(w.ctx).find((p) => p.name === "search:exa")).toMatchObject({ kind: "search", readPages: true, baseUrl: null })
  expect(() => setProvider(w.ctx, "search:exa", { baseUrl: "http://151.101.1.1" })).toThrow(/Re-enter the API key/)

  setProvider(w.ctx, "search:firecrawl", { apiKey: "", baseUrl: "http://151.101.1.1/fc" })
  setProvider(w.ctx, "search:searxng", { apiKey: "searx-token", baseUrl: "http://151.101.1.1/a" })
  expect(listProviders(w.ctx).find((p) => p.name === "search:searxng")).toMatchObject({ hasKey: true })
  setProvider(w.ctx, "search:searxng", { baseUrl: "http://151.101.1.1/b" })
  expect(listProviders(w.ctx).find((p) => p.name === "search:searxng")).toMatchObject({ hasKey: false, baseUrl: "http://151.101.1.1/b" })
})

const fetching = (url = "http://151.101.1.1/article") => engineWorld([use(["web_fetch", { url }]), say("done")])

test("web_fetch reads a page that refuses hortus through a service allowed to read pages, and says so", async () => {
  const w = fetching()
  setProvider(w.ctx, "search:brave", { apiKey: "BSA", baseUrl: "http://151.101.1.1" })
  setProvider(w.ctx, "search:exa", { apiKey: "exa-key", baseUrl: "http://151.101.1.1", readPages: true })
  const seen = await record(w.ctx, (s, res) =>
    s.url === "/contents" ? json(res, { results: [{ text: "Article body" }], statuses: [{ status: "success" }] }) : res.writeHead(403).end("blocked"),
  )
  const id = await w.start({ text: "read http://151.101.1.1/article" })

  expect(seen.map((s) => s.url)).toEqual(["/article", "/contents"])
  expect(JSON.parse(seen[1]!.body)).toEqual({ urls: ["http://151.101.1.1/article"], text: true })
  expect((await firstResult(w, id)).output).toBe("     1\t[The site answered 403, so this page was read through Exa.]\n     2\t\n     3\tArticle body")
})

test("web_fetch reads a page that needs JavaScript or is a PDF through a reading service, and falls back to the next one", async () => {
  for (const [served, reason] of [
    [{ type: "text/html", body: `<html><body><div id="root"></div><script src="/app.js"></script></body></html>` }, "shows its text only with JavaScript"],
    [{ type: "application/pdf", body: "%PDF-1.7" }, "sent a PDF"],
  ] as const) {
    const w = fetching()
    setProvider(w.ctx, "search:firecrawl", { apiKey: "", baseUrl: "http://151.101.1.1/fc", readPages: true })
    setProvider(w.ctx, "search:kagi", { apiKey: "kagi-key", baseUrl: "http://151.101.1.1", readPages: true })
    const seen = await record(w.ctx, (s, res) => {
      if (s.url === "/fc/v2/scrape") return json(res, { success: false, error: "Scrape failed" })
      if (s.url === "/api/v1/extract") return json(res, { data: [{ markdown: "# Rendered" }] })
      res.writeHead(200, { "content-type": served.type }).end(served.body)
    })
    const id = await w.start({ text: "read http://151.101.1.1/article" })

    expect(seen.map((s) => s.url)).toEqual(["/article", "/fc/v2/scrape", "/api/v1/extract"])
    expect(seen[1]!.headers.authorization).toBeUndefined()
    expect((await firstResult(w, id)).output).toContain(`[The site ${reason}, so this page was read through Kagi.]`)
  }
})

test("web_fetch keeps its usual answer when no service may read pages or the page is fine", async () => {
  const w = fetching()
  setProvider(w.ctx, "search:exa", { apiKey: "exa-key", baseUrl: "http://151.101.1.1" })
  const seen = await record(w.ctx, (_s, res) => res.writeHead(403).end())
  const id = await w.start({ text: "read http://151.101.1.1/article" })
  expect(seen.map((s) => s.url)).toEqual(["/article"])
  expect(await firstResult(w, id)).toMatchObject({ isError: true, output: expect.stringContaining("The server answered 403.") })
})

test("web_fetch never hands an address on a private network to a reading service", async () => {
  const w = fetching()
  w.ctx.config.network.egress_allow_cidrs = [{ cidr: "10.0.0.0/8" }]
  setProvider(w.ctx, "search:exa", { apiKey: "exa-key", baseUrl: "http://151.101.1.1", readPages: true })
  const seen = await record(w.ctx, (_s, res) => res.writeHead(403).end())
  await expect(webFetch(w.ctx, { allow: "global" }, "http://10.0.0.5/wiki", new AbortController().signal)).rejects.toThrow("The server answered 403.")
  expect(seen.map((s) => s.url)).toEqual(["/wiki"])
})
