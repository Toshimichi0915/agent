import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { expect, onTestFinished, test } from "vitest"

import { noRedirectFetch } from "../src/daemon/llm/types.ts"

test("noRedirectFetch does not throw a TypeError on a 304 response", async () => {
  const server = createServer((_req, res) => {
    res.writeHead(304).end()
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  onTestFinished(() => {
    server.closeAllConnections()
    server.close()
  })

  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const response = await noRedirectFetch(url)
  expect(response.status).toBe(304)
})
