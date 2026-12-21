import type { Server } from "node:http"
import type { AddressInfo } from "node:net"
import { createAdaptorServer } from "@hono/node-server"
import { expect, test } from "vitest"

import { getWorkspace } from "../src/daemon/core/acl.ts"
import { createApp } from "../src/daemon/http/app.ts"
import { routeByHost } from "../src/daemon/web/proxy.ts"
import { webVmOf } from "../src/daemon/web/sandbox.ts"
import { addSite } from "../src/daemon/web/sites.ts"
import { world } from "./helpers.ts"
import { cleanup } from "./vm-helpers.ts"
import { fakeWebVms, freePort, send, siteInput, until, webContext } from "./web-helpers.ts"

test("an app that refuses connections answers 503 with a retry hint rather than 502", async () => {
  const w = world()
  webContext(w.ctx)
  fakeWebVms(w.ctx)
  const id = await addSite(w.ctx, getWorkspace(w.ctx, w.teamWs)!, w.alice, siteInput(await freePort(), { command: "exit 1" }), { enabled: true })
  await until(() => webVmOf(w.ctx, w.teamWs)?.sites.get(id)?.state === "crash_loop", "the app to give up")
  const server = createAdaptorServer({ fetch: createApp(w.ctx).fetch }) as Server
  routeByHost(w.ctx, server)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  cleanup(() => server.close())
  const reply = await send((server.address() as AddressInfo).port, { host: "demo.apps.test:8080" })
  expect(reply.status).toBe(503)
  expect(reply.headers["retry-after"]).toBeDefined()
})
