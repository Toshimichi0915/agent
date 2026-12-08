import type { Server } from "node:http"
import { createRequire } from "node:module"
import type { AddressInfo } from "node:net"
import { setTimeout as sleep } from "node:timers/promises"
import { createAdaptorServer } from "@hono/node-server"
import { expect, test } from "vitest"
import { WebSocket } from "ws"

import { createApp } from "../src/daemon/http/app.ts"
import { routeByHost } from "../src/daemon/web/proxy.ts"
import { world } from "./helpers.ts"
import { cleanup } from "./vm-helpers.ts"
import { fakeWebVms, freePort, hostedSite, siteInput, webContext } from "./web-helpers.ts"

const WS_MODULE = createRequire(import.meta.url).resolve("ws")
const wsEcho = `node -e 'const { WebSocketServer } = require(${JSON.stringify(WS_MODULE)}); const server = require("http").createServer(); new WebSocketServer({ server }).on("connection", (ws) => ws.on("message", (m) => ws.send(m))); server.listen(Number(process.env.PORT), "127.0.0.1")'`

test("a WebSocket with no traffic in either direction is closed after the stream idle timeout", async () => {
  const w = world()
  webContext(w.ctx)
  fakeWebVms(w.ctx)
  await hostedSite(w.ctx, w.teamWs, w.alice.id, siteInput(await freePort(), { command: wsEcho }))
  w.ctx.config.web.stream_idle_timeout_s = 1
  const server = createAdaptorServer({ fetch: createApp(w.ctx).fetch }) as Server
  routeByHost(w.ctx, server)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  cleanup(() => server.close())
  const port = (server.address() as AddressInfo).port
  const socket = new WebSocket(`ws://127.0.0.1:${port}/`, { headers: { host: "demo.apps.test:8080" } })
  cleanup(() => socket.terminate())
  await new Promise((resolve, reject) => socket.once("open", resolve).once("error", reject))
  let closed = false
  socket.once("close", () => (closed = true))
  await sleep(3000)
  expect(closed).toBe(true)
})
