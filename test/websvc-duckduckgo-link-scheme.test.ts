import { expect, test } from "vitest"

import { webSearch } from "../src/daemon/engine/web.ts"
import { setProvider } from "../src/daemon/llm/index.ts"
import { engineWorld, say, serve, use } from "./engine-helpers.ts"

test("DuckDuckGo results whose address is not http or https are left out, as for every other service", async () => {
  const w = engineWorld([use(["web_search", { query: "vitest mocks" }]), say("done")])
  setProvider(w.ctx, "search:duckduckgo", { baseUrl: "http://151.101.1.1/ddg-scheme" })
  const page = `<div class="result"><a class="result__a" href="//duckduckgo.com/l/?uddg=javascript%3Aalert(1)">Click me</a></div>
    <div class="result"><a class="result__a" href="https://vitest.dev/">Vitest</a></div>`
  await serve(w.ctx, (_req, res) => res.writeHead(200, { "content-type": "text/html" }).end(page))
  const output = await webSearch(w.ctx, "vitest mocks", new AbortController().signal)
  expect(output).not.toContain("javascript:")
  expect(output).toContain("https://vitest.dev/")
})
