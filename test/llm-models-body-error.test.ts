import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { expect, onTestFinished, test } from "vitest"

import { setProvider } from "../src/daemon/llm/index.ts"
import { client, status } from "./client.ts"
import { world } from "./helpers.ts"

test("listing provider models returns 502 rather than 500 when the upstream drops the connection mid-body", async () => {
  const w = world()
  const admin = client(w.ctx, w.root)
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json", "transfer-encoding": "chunked" })
    res.write('{"data":[{"id":"a"')
    setTimeout(() => res.destroy(), 10)
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  onTestFinished(() => {
    server.closeAllConnections()
    server.close()
  })

  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  setProvider(w.ctx, "flaky", { api: "openai_chat", apiKey: "sk-flaky", baseUrl: url })

  expect(await status(admin.json("GET", "/api/admin/providers/flaky/models"))).toBe(502)
})
