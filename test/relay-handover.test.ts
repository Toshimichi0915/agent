import { afterEach, expect, test, vi } from "vitest"

import { domainOf } from "../src/daemon/relay/domains.ts"
import { setSiteDomain } from "../src/daemon/web/sites.ts"
import type { FakeRelay } from "./fake-relay.ts"
import { addWebSite, world as people } from "./helpers.ts"
import { relayWorld, startClient, until } from "./relay-helpers.ts"

afterEach(() => void vi.restoreAllMocks())

async function running(prepare: (relay: FakeRelay) => void = () => {}) {
  vi.spyOn(console, "log").mockImplementation(() => {})
  vi.spyOn(console, "warn").mockImplementation(() => {})
  vi.spyOn(Math, "random").mockReturnValue(0)
  const { ctx, relay } = await relayWorld()
  const { alice, teamWs } = people(ctx)
  const site = addWebSite(ctx, teamWs, { subdomain: "blog", visibility: "public" })
  prepare(relay)
  const client = startClient(ctx)
  const active = async (count: number) => {
    await until(() => relay.connections.length === count && relay.active === relay.connections[count - 1] && client.current?.routesUnanswered === false)
    return relay.active!
  }
  return { ctx, relay, client, alice, site, active, first: await active(1) }
}

test("once a handover has worked, the relay closing the old connection isn't reported as a problem", async () => {
  const { client, first, active } = await running()
  first.drain()
  await active(2)
  first.end("GOAWAY", { code: "drained" })
  await first.closed
  await until(() => first.socket.readyState === first.socket.CLOSED)
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
  expect(client.connectedSince).not.toBeNull()
  expect(client.problem).toBeNull()
})

test("losing a connection doesn't pause custom domains when the older one that is still open has none", async () => {
  const { ctx, relay, client, alice, site, first, active } = await running((r) => void (r.capabilities = ["tls_alpn01", "l7_public_edge"]))
  relay.capabilities = ["tls_alpn01", "l7_public_edge", "custom_domains"]
  first.drain()
  const second = await active(2)
  setSiteDomain(ctx, alice, site, { domain: "mybrand.net", wwwRedirect: false })
  await until(() => relay.domains.has("mybrand.net") && !client.current!.routesUnanswered)
  expect(domainOf(ctx, site)!.status).toBe("pending_dns")
  const sentBefore = first.received.filter(({ type }) => type === "SYNC_ROUTES").length
  vi.spyOn(Math, "random").mockReturnValue(1)
  second.socket.terminate()
  await second.closed
  for (let i = 0; i < 50; i++) await new Promise((resolve) => setImmediate(resolve))
  expect(domainOf(ctx, site)!.status).toBe("pending_dns")
  expect(first.received.filter(({ type }) => type === "SYNC_ROUTES")).toHaveLength(sentBefore)
})
