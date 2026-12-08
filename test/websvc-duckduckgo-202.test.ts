import { expect, test } from "vitest"

import { webSearch } from "../src/daemon/engine/web.ts"
import { setProvider } from "../src/daemon/llm/index.ts"
import { engineWorld, say, serve, use } from "./engine-helpers.ts"

test("DuckDuckGo answering 202, its bot check status, pauses it like a bot check page does", async () => {
  const w = engineWorld([use(["web_search", { query: "vitest mocks" }]), say("done")])
  setProvider(w.ctx, "search:duckduckgo", { baseUrl: "http://151.101.1.1/ddg-202" })
  await serve(w.ctx, (_req, res) => res.writeHead(202, { "content-type": "text/html" }).end("<html><body></body></html>"))
  await expect(webSearch(w.ctx, "vitest mocks", new AbortController().signal)).rejects.toThrow("bot check")
})
