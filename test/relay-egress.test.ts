import { networkInterfaces } from "node:os"
import { beforeEach, expect, test, vi } from "vitest"

import type { Ctx } from "../src/daemon/context.ts"
import { applyHardBlocked, egressFor, refreshHardBlocked } from "../src/daemon/core/egress.ts"
import { canonical, check, permits } from "../src/daemon/net/firewall.ts"
import { EgressBlocked } from "../src/daemon/net/http.ts"
import { beginEnrollment, completeEnrollment, savePolicy } from "../src/daemon/relay/store.ts"
import { sandboxEgress } from "../src/daemon/services/network.ts"
import { testContext, world } from "./helpers.ts"

const dns = vi.hoisted(() => ({ answers: {} as Record<string, string[] | undefined> }))

vi.mock("node:dns/promises", async (importActual) => ({
  ...(await importActual<typeof import("node:dns/promises")>()),
  lookup: async (host: string) => {
    const addresses = dns.answers[host]
    if (!addresses) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND" })
    return addresses.map((address) => ({ address, family: address.includes(":") ? 6 : 4 }))
  },
}))

const RELAY = "9.9.9.9"
const OTHER = "8.8.4.4"
const LOCAL = Object.values(networkInterfaces())
  .flat()
  .map((entry) => canonical(entry!.address.split("%")[0]!)!.toString())

beforeEach(() => {
  dns.answers = { "relay.example.net": [RELAY], "demo.hortus.me": [RELAY], "_hortus-probe.demo.hortus.app": [RELAY] }
})

async function behindRelay(change: (ctx: Ctx) => void = () => {}): Promise<Ctx> {
  const ctx = testContext()
  ctx.config.console.base_url = "https://demo.hortus.me"
  ctx.config.web.base_domain = "demo.hortus.app"
  Object.assign(ctx.config.relay, { enabled: true, endpoint: "relay.example.net" })
  ctx.config.network.egress_allow_cidrs = [{ cidr: "0.0.0.0/0" }, { cidr: "::/0" }]
  const names = { instanceId: "demo", consoleHost: "demo.hortus.me", webBaseDomain: "demo.hortus.app" }
  completeEnrollment(ctx, beginEnrollment(ctx, "relay.example.net", null), { ...names, policy: {} })
  change(ctx)
  await refreshHardBlocked(ctx)
  return ctx
}

const policyOf = (ctx: Ctx) => egressFor(ctx, { allow: "global" }).policy()
const verdicts = (ctx: Ctx, ip: string, ports: number[] = [22, 80, 443]) => ports.map((port) => check(policyOf(ctx), ip, port))
const targets = (ctx: Ctx, ipv4: string[], ipv6: string[] = []) => {
  savePolicy(ctx, { edge_dns_targets: { cname_target: null, ipv4, ipv6, acme_account_uri: null, caa_identities: [] } })
  applyHardBlocked(ctx)
}

test("sandboxes reach the relay on other ports, but never on 80 and 443, and its name still resolves for them", async () => {
  const ctx = await behindRelay()
  expect(verdicts(ctx, RELAY)).toEqual(["allowed", "relay", "relay"])
  expect(verdicts(ctx, `::ffff:${RELAY}`)).toEqual(["allowed", "relay", "relay"])
  expect(verdicts(ctx, OTHER)).toEqual(["allowed", "allowed", "allowed"])
  expect(permits(policyOf(ctx), RELAY, null)).toBe(true)
  expect(new EgressBlocked("relay.example.net:443", "relay").message).toContain("the relay through which people reach this server")
})

test("the sandbox of container services reaches the relay no more than the others, and a relay can't open the addresses that services have", async () => {
  const internal = "198.18.1.1"
  const ctx = await behindRelay((ctx) => {
    dns.answers = { "relay.example.net": [RELAY, internal], "demo.hortus.me": [RELAY, internal], "_hortus-probe.demo.hortus.app": [RELAY] }
    ctx.config.relay.allow_private_endpoint = true
  })
  const { teamWs: ws } = world(ctx)
  ctx.db.run("UPDATE workspaces SET service_allow_internal_egress = 1 WHERE id = ?", ws)
  for (const kind of ["execution", "web", "shell", "check", "service"] as const) {
    const policy = sandboxEgress(ctx, kind, ws).policy()
    expect(check(policy, RELAY, 443), kind).toBe("relay")
    for (const port of [22, 80, 443]) expect(check(policy, internal, port), kind).toBe("hard_blocked")
  }
})

test("the edge addresses that the relay reports are blocked the same way, as soon as its policy says so", async () => {
  const ctx = await behindRelay()
  const reset = vi.fn()
  ctx.runtime.connections.track({ ip: OTHER, port: 443, policy: egressFor(ctx, { allow: "global" }).policy, reset })
  targets(ctx, [OTHER], ["2606:4700::0:1"])
  expect(reset).toHaveBeenCalledOnce()
  expect(verdicts(ctx, OTHER)).toEqual(["allowed", "relay", "relay"])
  expect(verdicts(ctx, "2606:4700::1")).toEqual(["allowed", "relay", "relay"])
  targets(ctx, [])
  expect(verdicts(ctx, OTHER)).toEqual(["allowed", "allowed", "allowed"])
})

test("with the relay off, the address of the Console is blocked on every port, as without a relay", async () => {
  const ctx = await behindRelay((c) => void (c.config.relay.enabled = false))
  targets(ctx, [OTHER])
  expect(verdicts(ctx, RELAY)).toEqual(["hard_blocked", "hard_blocked", "hard_blocked"])
  expect(verdicts(ctx, OTHER)).toEqual(["allowed", "allowed", "allowed"])
})

test("an address of the Console or the web apps that isn't the relay's stays blocked on every port, also when the relay claims it as an edge address", async () => {
  dns.answers["demo.hortus.me"] = [RELAY, OTHER]
  dns.answers["_hortus-probe.demo.hortus.app"] = ["1.1.1.1"]
  const ctx = await behindRelay()
  targets(ctx, [OTHER, "1.1.1.1"])
  for (const ip of [OTHER, "1.1.1.1"]) expect(verdicts(ctx, ip)).toEqual(["hard_blocked", "hard_blocked", "hard_blocked"])
  expect(verdicts(ctx, RELAY)).toEqual(["allowed", "relay", "relay"])
})

test("a relay can't unblock this server's own addresses, its SSH address, private addresses or metadata services", async () => {
  const guarded = [...LOCAL, "127.0.0.9", "169.254.169.254", "0.0.0.0", "::1", "fe80::1", "fd00:ec2::254", "10.20.30.40", "192.168.7.7", "fd12::7", OTHER]
  for (const name of ["relay.example.net", "demo.hortus.me", "_hortus-probe.demo.hortus.app"]) dns.answers[name] = guarded
  dns.answers["ssh.example.net"] = [OTHER]
  const ctx = await behindRelay((c) => void (c.config.ssh.public_host = "ssh.example.net:22"))
  targets(
    ctx,
    guarded.filter((ip) => !ip.includes(":")),
    guarded.filter((ip) => ip.includes(":")),
  )
  for (const ip of guarded) expect(verdicts(ctx, ip), ip).toEqual(["hard_blocked", "hard_blocked", "hard_blocked"])
})

test("a relay in a private network keeps its address unblocked only as far as the settings allow private addresses", async () => {
  for (const name of Object.keys(dns.answers)) dns.answers[name] = ["10.0.0.9"]
  const ctx = await behindRelay((c) => void (c.config.relay.allow_private_endpoint = true))
  expect(verdicts(ctx, "10.0.0.9")).toEqual(["allowed", "relay", "relay"])
  ctx.config.network.egress_allow_cidrs = []
  expect(verdicts(ctx, "10.0.0.9")).toEqual(["not_public", "relay", "relay"])
})

test("a name that stops resolving keeps its last addresses, without holding on to those of other names", async () => {
  const ctx = await behindRelay()
  dns.answers = { "demo.hortus.me": [OTHER] }
  await refreshHardBlocked(ctx)
  expect(verdicts(ctx, RELAY)).toEqual(["allowed", "relay", "relay"])
  expect(verdicts(ctx, OTHER)).toEqual(["hard_blocked", "hard_blocked", "hard_blocked"])
  dns.answers = { "relay.example.net": [OTHER], "_hortus-probe.demo.hortus.app": [OTHER] }
  await refreshHardBlocked(ctx)
  expect(verdicts(ctx, OTHER)).toEqual(["allowed", "relay", "relay"])
  expect(verdicts(ctx, RELAY)).toEqual(["allowed", "allowed", "allowed"])
})

test("while the relay's own name was never found, the Console's address stays blocked on every port", async () => {
  delete dns.answers["relay.example.net"]
  const ctx = await behindRelay()
  expect(verdicts(ctx, RELAY)).toEqual(["hard_blocked", "hard_blocked", "hard_blocked"])
})
