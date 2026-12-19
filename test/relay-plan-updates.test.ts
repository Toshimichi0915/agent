import { afterEach, expect, test, vi } from "vitest"

import { storedPolicy } from "../src/daemon/relay/store.ts"
import { relayWorld, startClient, until } from "./relay-helpers.ts"

afterEach(() => void vi.restoreAllMocks())

test("the second of two quick policy changes is used completely, also when the reply to the routes comes in between", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {})
  vi.spyOn(console, "warn").mockImplementation(() => {})
  const { ctx, relay } = await relayWorld()
  const client = startClient(ctx)
  await until(() => client.current?.routesUnanswered === false)

  relay.changePolicy({ upgrade_url: "https://hortus.test/first" })
  relay.changePolicy({ upgrade_url: "https://hortus.test/second", edge_dns_targets: { cname_target: "edge.hortus.test", ipv4: ["203.0.113.9"] } })
  await until(() => storedPolicy(ctx).upgrade_url === "https://hortus.test/first", "the first change wasn't used")
  await new Promise((resolve) => setTimeout(resolve, 1500))

  expect(storedPolicy(ctx)).toMatchObject({ upgrade_url: "https://hortus.test/second", edge_dns_targets: { cname_target: "edge.hortus.test" } })
})
