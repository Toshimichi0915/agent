import { expect, test } from "vitest"

import { webSearch } from "../src/daemon/engine/web.ts"
import { setProvider } from "../src/daemon/llm/index.ts"
import { engineWorld, say, serve, use } from "./engine-helpers.ts"

test("every page a Tabstack report cites by number is listed, even past the result limit", async () => {
  const w = engineWorld([use(["web_search", { query: "vitest mocks" }]), say("done")])
  setProvider(w.ctx, "search:tabstack", { apiKey: "tab-key", baseUrl: "http://151.101.1.1" })
  const citedPages = Array.from({ length: 12 }, (_, i) => ({ title: `Page ${i + 1}`, url: `https://example.com/${i + 1}`, summary: "s" }))
  const complete = { report: "Vitest mocks modules with vi.mock [12].", metadata: { citedPages } }
  await serve(w.ctx, (_req, res) => res.writeHead(200, { "content-type": "text/event-stream" }).end(`event: complete\ndata: ${JSON.stringify(complete)}\n\n`))
  const output = await webSearch(w.ctx, "vitest mocks", new AbortController().signal)
  expect(output).toContain("https://example.com/12")
})
