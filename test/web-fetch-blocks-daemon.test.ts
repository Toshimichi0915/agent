import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { afterEach, expect, test } from "vitest"

import { engineWorld, say, use } from "./engine-helpers.ts"

const closers: (() => void)[] = []
afterEach(() => {
  for (const close of closers.splice(0)) close()
})

test("a hostile page fetched with web_fetch cannot freeze the whole daemon", { timeout: 180_000 }, async () => {
  const w = engineWorld([use(["web_fetch", { url: "http://151.101.1.1/page" }]), say("Read it.")])
  const page = "<html><body>" + "<div>".repeat((1024 * 1024) / 5) // 1 MiB of nested elements, a quarter of the 4 MB download cap
  const server = createServer((_req, res) => res.writeHead(200, { "content-type": "text/html" }).end(page))
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  closers.push(() => {
    server.closeAllConnections()
    server.close()
  })
  w.ctx.runtime.egressOverrides = { route: () => ({ host: "127.0.0.1", port: (server.address() as AddressInfo).port }) }

  const beats = [Date.now()]
  const beat = setInterval(() => beats.push(Date.now()), 20)
  closers.push(() => clearInterval(beat))
  const id = await w.start({ text: "summarise http://151.101.1.1/page" })
  clearInterval(beat)
  beats.push(Date.now())
  const longestStall = Math.max(...beats.slice(1).map((at, i) => at - beats[i]!))

  expect(w.row(id).status).toBe("waiting")
  const result = (await w.events(id)).find((e) => e.kind === "tool_result") as { output: string }
  expect(result.output).toContain("could not be turned into text")
  expect(longestStall).toBeLessThan(2_000)
})
