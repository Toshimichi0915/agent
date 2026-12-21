import { expect, test, vi } from "vitest"

import { BEHIND_RELAY, serverWithRelay } from "./cli-helpers.ts"

vi.mock("node:dns/promises", () => import("./no-dns.ts"))

test.each(["tls-alpn-01_failed", "dns-01_failed"])(
  "`hortus relay status`, all that is left while the Console has no certificate, says where to look when the authority couldn't check the address (%s)",
  async (error) => {
    const { ctx, client, run, withToken } = await serverWithRelay(BEHIND_RELAY)
    expect((await withToken()).code).toBe(0)
    await client.stop()
    ctx.db.run("DELETE FROM relay_acme_orders")
    const now = new Date().toISOString()
    ctx.db.run(
      "INSERT INTO relay_acme_orders (name, directory_url, started, failures, retry_at, error) VALUES ('demo.hortus.me', ?, ?, 1, ?, ?)",
      ctx.config.relay.acme.directory_url,
      now,
      now,
      error,
    )
    const { stdout } = await run(["status"])
    expect(stdout).toContain("hortus couldn't get a certificate for demo.hortus.me.")
    expect(stdout).toMatch(/hortusd log|DNS records/)
  },
)
