import type { Server } from "node:http"
import type { AddressInfo } from "node:net"
import { createAdaptorServer } from "@hono/node-server"
import { afterEach, expect, test } from "vitest"
import { WebSocket } from "ws"

import { createConsoleSession } from "../src/daemon/core/auth.ts"
import { createApp } from "../src/daemon/http/app.ts"
import { serveVnc } from "../src/daemon/http/vnc.ts"
import { world } from "./helpers.ts"
import { fakeLoginVms } from "./login-helpers.ts"

const closers: (() => void)[] = []
afterEach(() => {
  for (const close of closers.splice(0)) close()
})

test("with console.base_url written as HTTPS://..., the sign-in browser viewer accepts the same session cookie as the API", async () => {
  const { ctx, alice } = world()
  ctx.config.console.base_url = "HTTPS://localhost:7443"
  fakeLoginVms(ctx)
  const app = createApp(ctx)
  const server = createAdaptorServer({ fetch: app.fetch }) as Server
  serveVnc(ctx, server)
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  closers.push(() => {
    server.closeAllConnections()
    server.close()
  })
  const token = createConsoleSession(ctx, alice.id, { address: "test", device: "test" })
  const headers = {
    origin: "https://localhost:7443",
    host: "localhost:7443",
    "x-hortus": "1",
    "content-type": "application/json",
    cookie: `__Host-hortus=${token}`,
  }
  const started = await app.request("/api/login-vms", { method: "POST", headers, body: JSON.stringify({ targetScope: `user:${alice.id}` }) })
  expect(started.status).toBe(200)
  const { id } = (await started.json()) as { id: string }
  const { ticket } = (await (await app.request(`/api/login-vms/${id}/ticket`, { method: "POST", headers })).json()) as { ticket: string }

  const port = (server.address() as AddressInfo).port
  const socket = new WebSocket(`ws://127.0.0.1:${port}/api/login-vms/${id}/vnc`, ["hortus.vnc", ticket], {
    headers: { host: "localhost:7443", origin: "https://localhost:7443", cookie: `__Host-hortus=${token}` },
  })
  closers.push(() => socket.terminate())
  const opened = await new Promise<number>((resolve) => {
    socket.on("open", () => resolve(101))
    socket.on("unexpected-response", (_request, response) => resolve(response.statusCode ?? 0))
    socket.on("error", () => resolve(0))
  })
  expect(opened).toBe(101)
})
