import { isIP } from "node:net"
import { networkInterfaces } from "node:os"
import ipaddr from "ipaddr.js"

import type { CidrRule } from "../../shared/model.ts"
import { SERVICE_DOMAIN } from "../../shared/services.ts"
import type { Config } from "../config.ts"

type Addr = ipaddr.IPv4 | ipaddr.IPv6
type Cidr = [Addr, number]

export type DnsZone = { zone: string; ip: string; port: number }

export type Policy = {
  hardBlocked: ReadonlySet<string>
  relayAddresses: ReadonlySet<string>
  deny: Cidr[]
  allow: { cidr: Cidr; ports?: number[] }[]
  zones: DnsZone[]
  resolverEndpoints: ReadonlySet<string>
  resolvers: string[]
  blockedDomain: string | null
}

export const isInternalIp = (ip: string) => /^198\.1[89]\./.test(ip)

const HARD_BLOCKED_RANGES = new Set(["loopback", "unspecified", "linkLocal"])
const EC2_METADATA_V6 = "fd00:ec2::254"
const IPV4_COMPATIBLE = ipaddr.parseCIDR("::/96")

export function canonical(ip: string): Addr | null {
  if (!ipaddr.isValid(ip)) return null
  const addr = ipaddr.parse(ip)
  return addr.kind() === "ipv6" && (addr as ipaddr.IPv6).isIPv4MappedAddress() ? (addr as ipaddr.IPv6).toIPv4Address() : addr
}

export const settingIp = (text: string): Addr | null => (isIP(text) ? canonical(text) : null)

export function normalCidr(text: string): string | null {
  const [address, prefix, ...rest] = text.split("/")
  if (rest.length || !isIP(address ?? "") || !/^\d+$/.test(prefix ?? "") || !ipaddr.isValidCIDR(text)) return null
  return `${ipaddr.parse(address!).toNormalizedString()}/${Number(prefix)}`
}

export const zoneName = (zone: string): string | null => {
  const name = zone.toLowerCase().replace(/^\.|\.$/g, "")
  return /^([a-z0-9_]([a-z0-9_-]*[a-z0-9_])?\.)*[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(name) ? name : null
}

const within = (addr: Addr, [range, bits]: Cidr) => addr.kind() === range.kind() && addr.match(range, bits)

const isPublic = (addr: Addr) => addr.range() === "unicast" && !within(addr, IPV4_COMPATIBLE)
export const isPublicIp = (ip: string) => ipaddr.isValid(ip) && isPublic(ipaddr.parse(ip))

export function parseEndpoint(endpoint: string): { ip: string; port: number } | null {
  const bare = /^[0-9a-fA-F:.]+$/.test(endpoint) && ipaddr.IPv6.isValid(endpoint)
  const match = bare ? null : /^(?:\[([0-9a-fA-F:.]+)\]|([0-9.]+))(?::(\d+))?$/.exec(endpoint)
  const addr = settingIp(bare ? endpoint : (match?.[1] ?? match?.[2] ?? ""))
  const port = Number(match?.[3] ?? 53)
  return addr && port >= 1 && port <= 65535 ? { ip: addr.toString(), port } : null
}

export function localAddresses(): Set<string> {
  const out = new Set<string>()
  for (const list of Object.values(networkInterfaces())) for (const entry of list ?? []) out.add(canonical(entry.address.split("%")[0]!)!.toString())
  return out
}

export type EgressScope = { allow: "none" } | { allow: "global" } | { allow: "workspace"; rules: CidrRule[] }

export function buildPolicy(
  network: Config["network"],
  hardBlocked: ReadonlySet<string>,
  scope: EgressScope,
  blockedDomain: string | null = null,
  relayAddresses: ReadonlySet<string> = new Set(),
): Policy {
  const rules = scope.allow === "none" ? [] : [...network.egress_allow_cidrs, ...(scope.allow === "workspace" ? scope.rules : [])]
  const zones = rules.length
    ? network.internal_dns_zones.flatMap((z) =>
        parseEndpoint(z.resolver) ? [{ zone: z.zone.toLowerCase().replace(/^\.|\.$/g, ""), ...parseEndpoint(z.resolver)! }] : [],
      )
    : []
  return {
    hardBlocked,
    relayAddresses,
    deny: network.egress_deny_cidrs.map((c) => ipaddr.parseCIDR(c)),
    allow: rules.map((r) => ({ cidr: ipaddr.parseCIDR(r.cidr), ports: r.ports })),
    zones,
    resolverEndpoints: new Set(network.internal_dns_zones.flatMap((z) => (parseEndpoint(z.resolver) ? [endpointKey(parseEndpoint(z.resolver)!)] : []))),
    resolvers: network.dns_resolvers,
    blockedDomain,
  }
}

const endpointKey = (e: { ip: string; port: number }) => `${e.ip}|${e.port}`

export type Verdict = "allowed" | "hard_blocked" | "relay" | "denied" | "dns_port" | "not_public" | "invalid"

const RELAY_PORTS = [80, 443]

export function check(policy: Policy, ip: string, port: number | null): Verdict {
  const addr = canonical(ip)
  if (!addr || port === 0) return "invalid"
  const text = addr.toString()
  if (HARD_BLOCKED_RANGES.has(addr.range()) || isInternalIp(text) || text === EC2_METADATA_V6 || policy.hardBlocked.has(text)) return "hard_blocked"
  if (port !== null && RELAY_PORTS.includes(port) && policy.relayAddresses.has(text)) return "relay"
  if (policy.deny.some((cidr) => within(addr, cidr))) return "denied"
  if (port !== null && (port === 53 || policy.resolverEndpoints.has(endpointKey({ ip: text, port })))) return "dns_port"
  if (policy.allow.some((rule) => within(addr, rule.cidr) && (port === null || !rule.ports || rule.ports.includes(port)))) return "allowed"
  return isPublic(addr) ? "allowed" : "not_public"
}

export const permits = (policy: Policy, ip: string, port: number | null) => check(policy, ip, port) === "allowed"

export function inBlockedDomain(policy: Policy, name: string): boolean {
  const host = name.toLowerCase().replace(/\.$/, "")
  return [policy.blockedDomain, SERVICE_DOMAIN].some((domain) => !!domain && (host === domain || host.endsWith(`.${domain}`)))
}

export function zoneFor(policy: Policy, name: string): DnsZone | undefined {
  const host = name.toLowerCase().replace(/\.$/, "")
  return policy.zones.filter((z) => host === z.zone || host.endsWith(`.${z.zone}`)).sort((a, b) => b.zone.length - a.zone.length)[0]
}
