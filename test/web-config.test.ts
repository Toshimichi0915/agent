import dnsPacket from "dns-packet"
import { expect, test } from "vitest"

import { configSchema } from "../src/daemon/config.ts"
import { egressFor } from "../src/daemon/core/egress.ts"
import { updateWorkspace } from "../src/daemon/core/workspaces.ts"
import { dnsExchange, resolveHost } from "../src/daemon/net/dns.ts"
import { routeHost } from "../src/daemon/web/proxy.ts"
import { validReturnTo } from "../src/shared/web.ts"
import { world } from "./helpers.ts"
import { webContext } from "./web-helpers.ts"

test("web.base_domain must be a domain name that does not contain the Console's address", () => {
  expect(configSchema.parse({ web: { base_domain: "Apps.Example.NET" } }).web.base_domain).toBe("apps.example.net")
  expect(() => configSchema.parse({ web: { base_domain: "10.0.0.1" } })).toThrow()
  expect(() => configSchema.parse({ web: { base_domain: "[::1]" } })).toThrow()
  expect(() => configSchema.parse({ web: { base_domain: "-bad.example" } })).toThrow()
  expect(() => configSchema.parse({ console: { base_url: "https://hortus.apps.example.net" }, web: { base_domain: "apps.example.net" } })).toThrow(
    "sibling domain",
  )
  expect(configSchema.parse({}).web.base_domain).toBeNull()
})

test("hosts are matched case-insensitively, with the default port ignored", () => {
  const { ctx } = world()
  webContext(ctx, "https://hortus.example.net")
  expect(routeHost(ctx, "Demo.APPS.test")).toEqual({ kind: "site", subdomain: "demo" })
  expect(routeHost(ctx, "demo.apps.test:443")).toEqual({ kind: "site", subdomain: "demo" })
  expect(routeHost(ctx, "demo.apps.test:8443")).toEqual({ kind: "unknown" })
  expect(routeHost(ctx, "a.b.apps.test")).toEqual({ kind: "unknown" })
  expect(routeHost(ctx, "hortus.example.net:443")).toEqual({ kind: "console" })
  expect(routeHost(ctx, "elsewhere.example")).toEqual({ kind: "unknown" })
  ctx.config.web.base_domain = null
  expect(routeHost(ctx, "elsewhere.example")).toEqual({ kind: "console" })
})

test("return_to only ever leads back into the same app", () => {
  const origin = "https://demo.apps.test"
  expect(validReturnTo("/a/b?next=https://evil.example", origin)).toBe("/a/b?next=https://evil.example")
  for (const bad of ["//evil.example", "/\\evil.example", "https://evil.example", "a", "/x\ty", "/x\u007f", `/${"a".repeat(2048)}`, null])
    expect(validReturnTo(bad, origin)).toBe("/")
})

test("sandboxes can't look up names under the web app domain", async () => {
  const { ctx, teamWs } = world()
  webContext(ctx)
  const policy = egressFor(ctx, { allow: "workspace", workspaceId: teamWs }).policy()
  const query = (name: string) => dnsPacket.encode({ type: "query", id: 9, flags: dnsPacket.RECURSION_DESIRED, questions: [{ name, type: "A" }] })
  const asked: string[] = []
  const transport = async (_server: unknown, raw: Buffer) => {
    asked.push(dnsPacket.decode(raw).questions![0]!.name)
    return dnsPacket.encode({
      type: "response",
      id: 9,
      questions: dnsPacket.decode(raw).questions,
      answers: [{ type: "A", name: "x", data: "93.184.216.34", ttl: 60 }],
    })
  }
  expect(dnsPacket.decode((await dnsExchange(policy, query("demo.APPS.test"), false, transport))!)).toMatchObject({ rcode: "NXDOMAIN" })
  expect(dnsPacket.decode((await dnsExchange(policy, query("apps.test"), false, transport))!)).toMatchObject({ rcode: "NXDOMAIN" })
  await expect(resolveHost(policy, "demo.apps.test", transport)).resolves.toMatchObject({ ips: [] })
  expect((await resolveHost(policy, "example.com", transport)).ips).toEqual(["93.184.216.34"])
  expect(asked).toEqual(["example.com"])
})

test("only a System Admin lets a workspace's web apps reach internal networks", () => {
  const { ctx, root, alice, teamWs } = world()
  ctx.config.network.egress_allow_cidrs = [{ cidr: "10.0.0.0/8" }]
  expect(egressFor(ctx, { allow: "web", workspaceId: teamWs }).policy().allow).toEqual([])
  expect(() => updateWorkspace(ctx, alice, teamWs, { webAllowInternalEgress: true })).toThrow()
  updateWorkspace(ctx, root, teamWs, { webAllowInternalEgress: true })
  expect(egressFor(ctx, { allow: "web", workspaceId: teamWs }).policy().allow.length).toBeGreaterThan(0)
})
