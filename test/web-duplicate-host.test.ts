import type { Server } from "node:http"
import { connect, type AddressInfo } from "node:net"
import { createAdaptorServer } from "@hono/node-server"
import { expect, test } from "vitest"

import { createApp } from "../src/daemon/http/app.ts"
import { routeByHost } from "../src/daemon/web/proxy.ts"
import { world } from "./helpers.ts"
import { cleanup } from "./vm-helpers.ts"
import { fakeWebVms, freePort, hostedSite, siteInput, webContext } from "./web-helpers.ts"

test("a request with two Host headers is refused with 400 when web hosting is on", async () => {
  const w = world()
  webContext(w.ctx)
  fakeWebVms(w.ctx)
  await hostedSite(w.ctx, w.teamWs, w.alice.id, siteInput(await freePort()))
  const server = createAdaptorServer({ fetch: createApp(w.ctx).fetch }) as Server
  routeByHost(w.ctx, server)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  cleanup(() => server.close())
  const head = await new Promise<string>((resolve, reject) => {
    const socket = connect((server.address() as AddressInfo).port, "127.0.0.1", () =>
      socket.write("GET / HTTP/1.1\r\nHost: demo.apps.test:8080\r\nHost: hortus.test:8080\r\nConnection: close\r\n\r\n"),
    )
    let data = ""
    socket.on("data", (chunk) => (data += chunk))
    socket.on("end", () => resolve(data))
    socket.on("error", reject)
  })
  expect(head.split("\r\n")[0]).toBe("HTTP/1.1 400 Bad Request")
})
