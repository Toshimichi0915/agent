import { setTimeout as sleep } from "node:timers/promises"
import { expect, test } from "vitest"

import { webSearch } from "../src/daemon/engine/web.ts"
import { setProvider } from "../src/daemon/llm/index.ts"
import { engineWorld, say, serve, use } from "./engine-helpers.ts"

test("a DuckDuckGo search that would have to wait past its deadline for a free slot fails at once instead of queueing", async () => {
  const w = engineWorld([use(["web_search", { query: "vitest mocks" }]), say("done")])
  setProvider(w.ctx, "search:duckduckgo", { baseUrl: "http://151.101.1.1/ddg-queue" })
  await serve(w.ctx, (_req, res) =>
    res.writeHead(200, { "content-type": "text/html" }).end(`<div class="result"><a class="result__a" href="https://vitest.dev/">Vitest</a></div>`),
  )
  const stop = new AbortController()
  const searches = Array.from({ length: 4 }, () =>
    webSearch(w.ctx, "vitest mocks", stop.signal).then(
      (text) => ({ text }),
      (error: Error) => ({ error: error.message }),
    ),
  )
  const fourth = await Promise.race([searches[3]!, sleep(3000).then(() => "still waiting")])
  stop.abort()
  await Promise.all(searches)
  expect(fourth).not.toBe("still waiting")
}, 10_000)
