import type { Server } from "node:http"
import type { AddressInfo } from "node:net"
import { createAdaptorServer } from "@hono/node-server"
import { expect, test } from "vitest"

import { createApp } from "../src/daemon/http/app.ts"
import { routeByHost } from "../src/daemon/web/proxy.ts"
import { world } from "./helpers.ts"
import { cleanup } from "./vm-helpers.ts"
import { fakeWebVms, freePort, hostedSite, send, siteInput, webContext } from "./web-helpers.ts"

const [major, minor] = process.versions.node.split(".").map(Number) as [number, number]

test.skipIf(major < 24 || (major === 24 && minor < 9))(
  "a request asking to upgrade to something other than WebSocket is forwarded to the app as plain HTTP",
  async () => {
    const w = world()
    webContext(w.ctx)
    fakeWebVms(w.ctx)
    await hostedSite(w.ctx, w.teamWs, w.alice.id, siteInput(await freePort()))
    const server = createAdaptorServer({ fetch: createApp(w.ctx).fetch }) as Server
    routeByHost(w.ctx, server)
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
    cleanup(() => server.close())
    const port = (server.address() as AddressInfo).port
    const reply = await send(port, {
      host: "demo.apps.test:8080",
      path: "/plain",
      headers: { connection: "Upgrade, HTTP2-Settings", upgrade: "h2c", "http2-settings": "AAMAAABkAAQAAP__" },
    })
    expect(reply.status).toBe(200)
    const seen = JSON.parse(reply.body) as { headers: Record<string, string> }
    expect(seen.headers.upgrade).toBeUndefined()
    expect(seen.headers["http2-settings"]).toBeUndefined()
  },
)
