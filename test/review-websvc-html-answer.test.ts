import { expect, test } from "vitest"

import { setProvider } from "../src/daemon/llm/index.ts"
import { engineWorld, say, serve, use } from "./engine-helpers.ts"

test("web_search moves on to the next service when one answers 200 with a page that is not JSON", async () => {
  const w = engineWorld([use(["web_search", { query: "vitest mocks" }]), say("done")])
  setProvider(w.ctx, "search:brave", { apiKey: "BSA-key", baseUrl: "http://151.101.1.1" })
  setProvider(w.ctx, "search:searxng", { baseUrl: "http://151.101.1.1/searx" })
  await serve(w.ctx, (req, res) => {
    if (req.url!.startsWith("/res/")) return res.writeHead(200, { "content-type": "text/html" }).end("<html><body>Please sign in to the proxy</body></html>")
    res
      .writeHead(200, { "content-type": "application/json" })
      .end(JSON.stringify({ results: [{ title: "Vitest", url: "https://vitest.dev/", content: "Testing" }] }))
  })
  const id = await w.start({ text: "look it up" })
  const result = (await w.events(id)).find((e) => e.kind === "tool_result") as { output: string }
  expect(result.output).toContain("These results are from SearXNG.")
})
