import { existsSync, readFileSync } from "node:fs"
import { expect, test } from "vitest"

import { createContext } from "../src/daemon/context.ts"
import { dispatcherFor, egressFor, refreshHardBlocked } from "../src/daemon/core/egress.ts"
import { check } from "../src/daemon/net/firewall.ts"
import type { Snapshot } from "../src/shared/model.ts"
import { client, status } from "./client.ts"
import { world } from "./helpers.ts"

const NETWORK = {
  dnsResolvers: ["9.9.9.9"],
  internalDnsZones: [{ zone: "Corp.Example.", resolver: "10.0.0.53" }],
  egressDenyCidrs: ["10.9.0.0/16"],
  egressAllowCidrs: [{ cidr: "10.0.0.0/8", ports: [443] }],
}

test("a System Admin edits network settings; they are validated, persisted and shown only to admins", async () => {
  const w = world()
  const admin = client(w.ctx, w.root)
  expect(await status(client(w.ctx, w.alice).json("PUT", "/api/admin/network", NETWORK))).toBe(403)
  for (const bad of [
    { dnsResolvers: [] },
    { dnsResolvers: ["dns.google"] },
    { internalDnsZones: [{ zone: "bad zone", resolver: "10.0.0.53" }] },
    { internalDnsZones: [{ zone: "corp", resolver: "ns.corp" }] },
    { egressDenyCidrs: ["10.0.0.0"] },
    { egressAllowCidrs: [{ cidr: "nope" }] },
  ]) {
    expect(await status(admin.json("PUT", "/api/admin/network", { ...NETWORK, ...bad })), JSON.stringify(bad)).toBe(400)
  }
  await admin.json("PUT", "/api/admin/network", NETWORK)

  const expected = {
    dnsResolvers: ["9.9.9.9"],
    internalDnsZones: [{ zone: "corp.example", resolver: "10.0.0.53" }],
    egressDenyCidrs: ["10.9.0.0/16"],
    egressAllowCidrs: [{ cidr: "10.0.0.0/8", ports: [443] }],
  }
  expect((await admin.json<Snapshot>("GET", "/api/snapshot")).admin!.network).toEqual(expected)
  expect((await client(w.ctx, w.alice).json<Snapshot>("GET", "/api/snapshot")).admin).toBeNull()
  expect(JSON.parse(readFileSync(w.ctx.paths.config, "utf8")).network.dns_resolvers).toEqual(["9.9.9.9"])
  const reloaded = createContext(w.ctx.paths.home)
  expect(reloaded.config.network.internal_dns_zones).toEqual(expected.internalDnsZones)
  reloaded.db.close()
})

test("the global daily budget, pause switch and provider keys are admin-only", async () => {
  const w = world()
  const admin = client(w.ctx, w.root)
  const member = client(w.ctx, w.alice)
  expect(await status(member.json("PUT", "/api/admin/limits", { globalDailyUsd: 5 }))).toBe(403)
  expect(await status(member.json("PUT", "/api/admin/paused", { paused: true }))).toBe(403)
  expect(await status(member.json("PUT", "/api/admin/providers/anthropic", { apiKey: "sk-ant-test" }))).toBe(403)
  expect(await status(admin.json("PUT", "/api/admin/limits", { globalDailyUsd: 0 }))).toBe(400)
  expect(await status(admin.json("PUT", "/api/admin/providers/Bad Name!", { apiKey: "sk-test" }))).toBe(400)
  expect(await status(admin.json("PUT", "/api/admin/providers/custom-gw", { apiKey: "sk-test" }))).toBe(400)

  await admin.json("PUT", "/api/admin/limits", { globalDailyUsd: 12.5 })
  await admin.json("PUT", "/api/admin/paused", { paused: true })
  await admin.json("PUT", "/api/admin/providers/anthropic", { apiKey: "sk-ant-secret-key" })
  const snapshot = await admin.json<Snapshot>("GET", "/api/snapshot")
  expect(snapshot.admin).toMatchObject({ globalDailyUsd: 12.5, paused: true, providers: [{ name: "anthropic" }] })
  expect(JSON.stringify(snapshot)).not.toContain("sk-ant-secret-key")
  expect(existsSync(w.ctx.paths.paused)).toBe(true)
  expect(w.ctx.db.get<{ encrypted_config: Buffer }>("SELECT * FROM llm_providers")!.encrypted_config.includes("sk-ant-secret-key")).toBe(false)
  await admin.json("PUT", "/api/admin/paused", { paused: false })
  expect(existsSync(w.ctx.paths.paused)).toBe(false)
})

test("open connections are reset as soon as a network or workspace egress edit stops permitting them", async () => {
  const w = world()
  const admin = client(w.ctx, w.root)
  await admin.json("PUT", "/api/admin/network", NETWORK)
  await admin.json("PATCH", `/api/workspaces/${w.teamWs}`, { egressAllowCidrs: [{ cidr: "10.1.0.0/16" }] })
  const workspace = egressFor(w.ctx, { allow: "workspace", workspaceId: w.teamWs })
  const global = egressFor(w.ctx, { allow: "global" })
  expect(check(workspace.policy(), "10.1.2.3", 8080)).toBe("allowed")
  expect(check(egressFor(w.ctx, { allow: "workspace", workspaceId: w.aliceWs }).policy(), "10.1.2.3", 8080)).toBe("not_public")
  expect(check(global.policy(), "10.1.2.3", 443)).toBe("allowed")
  expect(check(egressFor(w.ctx, { allow: "none" }).policy(), "10.1.2.3", 443)).toBe("not_public")

  const reset: string[] = []
  const { connections } = w.ctx.runtime
  connections.track({ ip: "10.1.2.3", port: 8080, policy: workspace.policy, reset: () => reset.push("workspace") })
  connections.track({ ip: "10.1.2.3", port: 443, policy: global.policy, reset: () => reset.push("global") })
  connections.track({ ip: "93.184.216.34", port: 443, policy: global.policy, reset: () => reset.push("public") })

  await client(w.ctx, w.alice).json("PATCH", `/api/workspaces/${w.teamWs}`, { name: "renamed" })
  expect(reset).toEqual([])
  await admin.json("PATCH", `/api/workspaces/${w.teamWs}`, { egressAllowCidrs: [] })
  expect(reset).toEqual(["workspace"])
  await admin.json("PUT", "/api/admin/network", { ...NETWORK, egressDenyCidrs: ["10.1.0.0/16"] })
  expect(reset).toEqual(["workspace", "global"])
  expect(connections.size).toBe(1)
})

test("the daemon's own addresses and the Console host are hard-blocked, even when allow-listed", async () => {
  const w = world()
  w.ctx.config.network.egress_allow_cidrs = [{ cidr: "127.0.0.0/8" }, { cidr: "0.0.0.0/0" }]
  await refreshHardBlocked(w.ctx)
  const { policy } = egressFor(w.ctx, { allow: "global" })
  expect(check(policy(), "127.0.0.1", 7443)).toBe("hard_blocked")
  expect(w.ctx.runtime.hardBlocked.has("127.0.0.1")).toBe(true)
  expect(dispatcherFor(w.ctx, { allow: "global" })).toBe(dispatcherFor(w.ctx, { allow: "global" }))
  expect(dispatcherFor(w.ctx, { allow: "workspace", workspaceId: w.teamWs })).not.toBe(dispatcherFor(w.ctx, { allow: "global" }))
})
