import type { Server } from "node:http"
import type { AddressInfo } from "node:net"
import { createAdaptorServer } from "@hono/node-server"
import { expect, test, vi } from "vitest"

import { createApp } from "../src/daemon/http/app.ts"
import { routeByHost } from "../src/daemon/web/proxy.ts"
import { world } from "./helpers.ts"
import { cleanup } from "./vm-helpers.ts"
import { fakeWebVms, freePort, hostedSite, send, siteInput, webContext } from "./web-helpers.ts"

test("a finished request to a public app leaves no lifetime timer behind", async () => {
  const w = world()
  webContext(w.ctx)
  fakeWebVms(w.ctx)
  await hostedSite(w.ctx, w.teamWs, w.alice.id, siteInput(await freePort()))
  const server = createAdaptorServer({ fetch: createApp(w.ctx).fetch }) as Server
  routeByHost(w.ctx, server)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  cleanup(() => server.close())
  const port = (server.address() as AddressInfo).port
  const lifetime = w.ctx.config.web.public_max_stream_min * 60_000
  const started: NodeJS.Timeout[] = []
  const setSpy = vi.spyOn(globalThis, "setTimeout")
  cleanup(() => setSpy.mockRestore())
  for (let i = 0; i < 5; i++) expect((await send(port, { host: "demo.apps.test:8080" })).status).toBe(200)
  setSpy.mock.calls.forEach((call, i) => call[1] === lifetime && started.push(setSpy.mock.results[i]!.value as NodeJS.Timeout))
  expect(started.length).toBe(5)
  expect(started.filter((timer) => !(timer as unknown as { _destroyed: boolean })._destroyed).length).toBe(0)
})
