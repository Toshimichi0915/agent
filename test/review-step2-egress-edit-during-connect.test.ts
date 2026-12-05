import { createServer, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { afterEach, expect, test } from "vitest"

import { configSchema } from "../src/daemon/config.ts"
import { buildPolicy } from "../src/daemon/net/firewall.ts"
import { Connections, createDispatcher, safeFetch } from "../src/daemon/net/http.ts"

const servers: Server[] = []
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections()
    server.close()
  }
})

// An admin's deny-list edit runs connections.reevaluate(). A host HTTP socket that is still
// connecting at that moment is not registered yet, so it escapes the re-check; once connected it
// is registered with the old verdict never re-examined and undici keeps it in its keep-alive pool,
// where every later request to the same origin reuses it without going through connect() again.
test("a host HTTP connection that was being opened while the admin denied its address is not kept and reused afterwards", async () => {
  const server = createServer((_req, res) => res.end("secret"))
  servers.push(server)
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  const port = (server.address() as AddressInfo).port

  const state = { network: configSchema.parse({ network: {} }).network }
  const connections = new Connections()
  let edited = false
  const dispatcher = createDispatcher({
    policy: () => buildPolicy(state.network, new Set(), { allow: "global" }),
    connections,
    route: () => {
      if (!edited) {
        edited = true
        state.network = configSchema.parse({ network: { egress_deny_cidrs: ["93.184.216.0/24"] } }).network
        connections.reevaluate()
      }
      return { host: "127.0.0.1", port }
    },
  })

  await safeFetch("http://93.184.216.34/", { dispatcher, redirects: { max: 0 } }).then(
    (r) => r.text(),
    () => null,
  )
  await new Promise((resolve) => setTimeout(resolve, 100))
  const later = await safeFetch("http://93.184.216.34/", { dispatcher, redirects: { max: 0 } }).then(
    (r) => r.text(),
    (e: { code?: string }) => e.code ?? "error",
  )
  expect(later).toBe("egress_blocked")
  await dispatcher.close()
})
