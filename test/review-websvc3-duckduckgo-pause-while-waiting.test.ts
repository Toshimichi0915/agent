import { expect, test } from "vitest"

import { webSearch } from "../src/daemon/engine/web.ts"
import { setProvider } from "../src/daemon/llm/index.ts"
import { engineWorld, say, serve, use } from "./engine-helpers.ts"

test("a DuckDuckGo search waiting for its slot is not sent once an earlier search ran into a bot check", async () => {
  const w = engineWorld([use(["web_search", { query: "vitest mocks" }]), say("done")])
  setProvider(w.ctx, "search:duckduckgo", { baseUrl: "http://151.101.1.1/ddg-wait" })
  let hits = 0
  await serve(w.ctx, (_req, res) => {
    hits++
    res.writeHead(200, { "content-type": "text/html" }).end(`<form id="challenge-form"></form>`)
  })
  const signal = new AbortController().signal
  const first = webSearch(w.ctx, "one", signal).catch((error: Error) => error.message)
  const second = webSearch(w.ctx, "two", signal).catch((error: Error) => error.message)
  expect(await first).toContain("bot check")
  expect(await second).toContain("bot check recently")
  expect(hits).toBe(1)
}, 20_000)
