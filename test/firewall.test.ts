import { expect, test } from "vitest"

import { configSchema } from "../src/daemon/config.ts"
import { buildPolicy, canonical, check, parseEndpoint, zoneFor, type EgressScope } from "../src/daemon/net/firewall.ts"

function policy(network: object = {}, scope: EgressScope = { allow: "global" }, hardBlocked: string[] = ["203.0.113.7"]) {
  return buildPolicy(configSchema.parse({ network }).network, new Set(hardBlocked), scope)
}

test("the default policy reaches public addresses only", () => {
  const p = policy()
  const verdicts = (ips: string[]) => ips.map((ip) => check(p, ip, 443))
  expect(verdicts(["93.184.216.34", "2606:4700::1111"])).toEqual(["allowed", "allowed"])
  expect(verdicts(["10.0.0.1", "172.16.5.5", "192.168.1.1", "100.64.0.1", "fc00::1", "224.0.0.1", "255.255.255.255", "240.0.0.1"])).toEqual(
    Array(8).fill("not_public"),
  )
  expect(verdicts(["64:ff9b::a00:1", "64:ff9b:1::1", "2002:a00:1::1", "2001::1"])).toEqual(Array(4).fill("not_public"))
  expect(verdicts(["::808:808", "0:0:0:0:0:0:8.8.8.8", "::2"])).toEqual(Array(3).fill("not_public"))
  expect(verdicts(["nonsense", "example.com", ""])).toEqual(Array(3).fill("invalid"))
})

test("legacy numeric spellings are judged as the address they resolve to", () => {
  const p = policy()
  expect(["0x7f.1", "017700000001", "2130706433", "127.1", "0177.0.0.1"].map((ip) => check(p, ip, 80))).toEqual(Array(5).fill("hard_blocked"))
  expect(canonical("0x7f.1")!.toString()).toBe("127.0.0.1")
})

test("loopback, link-local, metadata and the host's own addresses can never be allowed", () => {
  const everything = [{ cidr: "0.0.0.0/0" }, { cidr: "::/0" }]
  const p = policy({ egress_allow_cidrs: everything })
  for (const ip of ["127.0.0.1", "127.8.8.8", "::1", "0.0.0.0", "0.1.2.3", "::", "169.254.169.254", "169.254.1.1", "fe80::1", "fd00:ec2::254", "203.0.113.7"])
    expect([ip, check(p, ip, 443)]).toEqual([ip, "hard_blocked"])
  expect(check(p, "10.1.2.3", 443)).toBe("allowed")
})

test("IPv4-mapped IPv6 is judged as the IPv4 address it carries", () => {
  const p = policy({ egress_allow_cidrs: [{ cidr: "10.20.30.0/24" }] })
  expect(check(p, "::ffff:127.0.0.1", 80)).toBe("hard_blocked")
  expect(check(p, "::ffff:10.0.0.1", 80)).toBe("not_public")
  expect(check(p, "::ffff:10.20.30.9", 80)).toBe("allowed")
  expect(check(p, "::ffff:203.0.113.7", 80)).toBe("hard_blocked")
  expect(check(p, "::ffff:8.8.8.8", 80)).toBe("allowed")
})

test("deny beats allow, and deny also covers public addresses", () => {
  const p = policy({ egress_allow_cidrs: [{ cidr: "10.0.0.0/8" }], egress_deny_cidrs: ["10.9.0.0/16", "93.184.216.0/24"] })
  expect(check(p, "10.1.1.1", 22)).toBe("allowed")
  expect(check(p, "10.9.1.1", 22)).toBe("denied")
  expect(check(p, "93.184.216.34", 443)).toBe("denied")
})

test("allow rules can be limited to ports and never open DNS", () => {
  const p = policy({
    egress_allow_cidrs: [{ cidr: "10.20.30.0/24", ports: [443, 22] }, { cidr: "10.50.0.0/16" }],
    internal_dns_zones: [{ zone: "internal.corp", resolver: "10.50.0.53:5353" }],
  })
  expect([443, 22, 80].map((port) => check(p, "10.20.30.4", port))).toEqual(["allowed", "allowed", "not_public"])
  expect(check(p, "10.50.1.1", 8080)).toBe("allowed")
  expect(check(p, "10.50.1.1", 53)).toBe("dns_port")
  expect(check(p, "8.8.8.8", 53)).toBe("dns_port")
  expect(check(p, "10.50.0.53", 5353)).toBe("dns_port")
  expect(check(p, "10.50.0.53", 443)).toBe("allowed")
  expect(check(p, "10.20.30.4", null)).toBe("allowed")
})

test("workspace rules add to global ones, and public-only callers ignore both", () => {
  const network = { egress_allow_cidrs: [{ cidr: "10.1.0.0/16" }], internal_dns_zones: [{ zone: "Internal.Corp.", resolver: "10.1.0.53" }] }
  const workspace = policy(network, { allow: "workspace", rules: [{ cidr: "10.2.0.0/16" }] })
  const global = policy(network, { allow: "global" })
  const none = policy(network, { allow: "none" })
  expect([workspace, global, none].map((p) => check(p, "10.1.1.1", 443))).toEqual(["allowed", "allowed", "not_public"])
  expect([workspace, global, none].map((p) => check(p, "10.2.1.1", 443))).toEqual(["allowed", "not_public", "not_public"])
  expect([workspace, global, none].map((p) => zoneFor(p, "db.internal.corp")?.ip)).toEqual(["10.1.0.53", "10.1.0.53", undefined])
  expect(check(none, "10.1.0.53", 53)).toBe("dns_port")
})

test("internal zones are only active when some allow rule exists, and match whole labels", () => {
  const zones = [
    { zone: "corp", resolver: "10.0.0.53:53" },
    { zone: "eng.corp", resolver: "[fd12::53]:5300" },
  ]
  expect(zoneFor(policy({ internal_dns_zones: zones }), "a.corp")).toBeUndefined()
  const p = policy({ internal_dns_zones: zones, egress_allow_cidrs: [{ cidr: "10.0.0.0/8" }] })
  expect(zoneFor(p, "a.corp.")).toMatchObject({ ip: "10.0.0.53", port: 53 })
  expect(zoneFor(p, "CORP")).toMatchObject({ ip: "10.0.0.53" })
  expect(zoneFor(p, "x.eng.corp")).toMatchObject({ ip: "fd12::53", port: 5300 })
  expect(zoneFor(p, "notcorp")).toBeUndefined()
  expect(zoneFor(p, "corp.example.com")).toBeUndefined()
})

test("resolver endpoints parse with and without ports", () => {
  expect(parseEndpoint("10.0.0.53")).toEqual({ ip: "10.0.0.53", port: 53 })
  expect(parseEndpoint("10.0.0.53:5353")).toEqual({ ip: "10.0.0.53", port: 5353 })
  expect(parseEndpoint("[fd12::53]:5300")).toEqual({ ip: "fd12::53", port: 5300 })
  expect(parseEndpoint("[fd12::53]")).toEqual({ ip: "fd12::53", port: 53 })
  expect(parseEndpoint("1:2:3:4:5:6:7:8")).toEqual({ ip: "1:2:3:4:5:6:7:8", port: 53 })
  expect(parseEndpoint("fd12::53")).toEqual({ ip: "fd12::53", port: 53 })
  expect(parseEndpoint("[1:2:3:4:5:6:7:8]:5300")).toEqual({ ip: "1:2:3:4:5:6:7:8", port: 5300 })
  expect(parseEndpoint("fd12::53]")).toBeNull()
  expect(parseEndpoint("fe80::1%eth0")).toBeNull()
  expect(parseEndpoint("resolver.corp:53")).toBeNull()
  expect(parseEndpoint("10.0.0.53:99999")).toBeNull()
})
