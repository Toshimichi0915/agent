import { expect, test, vi } from "vitest"

import type { ConfigChange } from "../src/daemon/config.ts"
import { BEHIND_RELAY, serverWithRelay } from "./cli-helpers.ts"
import { until } from "./relay-helpers.ts"

vi.mock("node:dns/promises", () => import("./no-dns.ts"))

async function enrolledServer(change?: ConfigChange) {
  const { ctx, run, withToken } = await serverWithRelay(change)
  expect((await withToken()).code).toBe(0)
  return { ctx, run }
}

test("turning the relay off before the restart says that the Console's saved address needs the relay", async () => {
  const { ctx, run } = await enrolledServer()
  expect(ctx.config.console.base_url).toBe("http://localhost:7443")
  expect((await run(["off"])).stdout).toContain(`set console.base_url in ${ctx.paths.config}`)
})

test("`hortus relay status` says why a certificate can't be had", async () => {
  vi.spyOn(console, "warn").mockImplementation(() => {})
  const { ctx, run } = await enrolledServer(BEHIND_RELAY)
  await until(() => ctx.db.get("SELECT 1 FROM relay_acme_orders WHERE error = 'unreachable'"))
  expect((await run(["status"])).stdout).toContain("can't reach the certificate authority")
})
