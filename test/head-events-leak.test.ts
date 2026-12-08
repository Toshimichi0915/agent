import { request, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { setTimeout as sleep } from "node:timers/promises"
import { createAdaptorServer } from "@hono/node-server"
import { afterEach, expect, test } from "vitest"

import { createConsoleSession } from "../src/daemon/core/auth.ts"
import { createApp } from "../src/daemon/http/app.ts"
import { world } from "./helpers.ts"

const servers: Server[] = []
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections()
    server.close()
  }
})

test("a HEAD request to /api/events that has already been answered leaves no event stream registered", async () => {
  const { ctx, alice } = world()
  const token = createConsoleSession(ctx, alice.id, { address: "test", device: "test" })
  const server = createAdaptorServer({ fetch: createApp(ctx).fetch }) as Server
  servers.push(server)
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  const port = (server.address() as AddressInfo).port
  for (let i = 0; i < 5; i++) {
    const status = await new Promise<number>((resolve) => {
      const req = request(
        { host: "127.0.0.1", port, path: "/api/events", method: "HEAD", headers: { host: "localhost:7443", cookie: `hortus=${token}` } },
        (res) => {
          res.resume()
          res.on("end", () => resolve(res.statusCode ?? 0))
        },
      )
      req.end()
    })
    expect(status).toBe(200)
  }
  await sleep(300)
  expect(ctx.runtime.streams.size).toBe(0)
})
