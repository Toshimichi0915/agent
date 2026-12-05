import { request, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { setTimeout as sleep } from "node:timers/promises"
import { createAdaptorServer } from "@hono/node-server"
import { expect, test } from "vitest"

import { createApp } from "../src/daemon/http/app.ts"
import { routeByHost } from "../src/daemon/web/proxy.ts"
import { world } from "./helpers.ts"
import { cleanup } from "./vm-helpers.ts"
import { fakeWebVms, freePort, hostedSite, siteInput, webContext } from "./web-helpers.ts"

const held = `node -e 'require("http").createServer((q, s) => { if (q.url === "/hold") return; s.end("ok") }).listen(Number(process.env.PORT), "127.0.0.1")'`

test("a site's connection limit holds when many requests arrive at the same moment", async () => {
  const w = world()
  webContext(w.ctx)
  fakeWebVms(w.ctx)
  await hostedSite(w.ctx, w.teamWs, w.alice.id, siteInput(await freePort(), { command: held }))
  w.ctx.config.web.max_conns_per_site = 2
  const server = createAdaptorServer({ fetch: createApp(w.ctx).fetch }) as Server
  routeByHost(w.ctx, server)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  cleanup(() => server.close())
  const port = (server.address() as AddressInfo).port
  const statuses: number[] = []
  for (let i = 0; i < 8; i++) {
    const req = request({ host: "127.0.0.1", port, path: "/hold", headers: { host: "demo.apps.test:8080" } }, (res) => statuses.push(res.statusCode!))
    req.on("error", () => {})
    req.end()
    cleanup(() => req.destroy())
  }
  await sleep(1500)
  expect(w.ctx.runtime.webStreams.size).toBeLessThanOrEqual(2)
  expect(statuses.filter((status) => status === 503).length).toBe(6)
})
