import { lookup } from "node:dns/promises"
import { closeSync, existsSync, openSync, rmSync } from "node:fs"
import type { Agent } from "undici"

import type { NetworkInput } from "../../shared/api.ts"
import type { CidrRule } from "../../shared/model.ts"
import { changedSettings, editConfig, splitHostPort, type Config } from "../config.ts"
import type { Ctx } from "../context.ts"
import { json } from "../db/index.ts"
import type { UserRow } from "../db/rows.ts"
import { invalid } from "../errors.ts"
import { buildPolicy, canonical, isPublicIp, localAddresses, normalCidr, parseEndpoint, settingIp, zoneName, type EgressScope } from "../net/firewall.ts"
import { createDispatcher, type Egress } from "../net/http.ts"
import { storedPolicy } from "../relay/store.ts"
import { getWorkspace, requireSysAdmin } from "./acl.ts"
import { normalizeCidrs, NOT_A_CIDR } from "./workspaces.ts"

export type EgressTarget = { allow: "none" } | { allow: "global" } | { allow: "workspace" | "shell" | "web" | "service"; workspaceId: string }

export function egressFor(ctx: Ctx, target: EgressTarget): Egress {
  const scope = (): EgressScope => {
    if (target.allow === "none" || target.allow === "global") return target
    const w = getWorkspace(ctx, target.workspaceId)
    if (target.allow === "shell" && !w?.ssh_allow_internal_egress) return { allow: "none" }
    if (target.allow === "web" && !w?.web_allow_internal_egress) return { allow: "none" }
    if (target.allow === "service" && !w?.service_allow_internal_egress) return { allow: "none" }
    return { allow: "workspace", rules: json<CidrRule[]>(w?.egress_allow_cidrs ?? "[]") }
  }
  return {
    policy: () => buildPolicy(ctx.config.network, ctx.runtime.hardBlocked, scope(), ctx.config.web.base_domain, ctx.runtime.relayAddresses),
    connections: ctx.runtime.connections,
    ...ctx.runtime.egressOverrides,
  }
}

export function dispatcherFor(ctx: Ctx, target: EgressTarget): Agent {
  const key = target.allow === "workspace" ? `workspace:${target.workspaceId}` : target.allow
  let dispatcher = ctx.runtime.dispatchers.get(key)
  if (!dispatcher) ctx.runtime.dispatchers.set(key, (dispatcher = createDispatcher(egressFor(ctx, target))))
  return dispatcher
}

let probeWarned = false

function ownHosts({ console, ssh, web, relay }: Config) {
  return {
    console: new URL(console.base_url).hostname,
    ssh: ssh.public_host && splitHostPort(ssh.public_host, 22)!.host,
    probe: web.base_domain && `_hortus-probe.${web.base_domain}`,
    relay: relay.enabled && relay.endpoint ? splitHostPort(relay.endpoint, 443)!.host : null,
  }
}

export async function refreshHardBlocked(ctx: Ctx): Promise<void> {
  const { probe, ...hosts } = ownHosts(ctx.config)
  for (const host of [...Object.values(hosts), probe]) {
    if (!host) continue
    try {
      const found = await lookup(host.replace(/^\[|\]$/g, ""), { all: true })
      ctx.runtime.resolvedHosts.set(
        host,
        found.map(({ address }) => canonical(address)!.toString()),
      )
    } catch {
      if (host === probe && !probeWarned) {
        probeWarned = true
        console.warn(
          `hortusd: ${probe} does not resolve, so web apps may not be reachable. Add a wildcard DNS record for *.${ctx.config.web.base_domain} that points at ${hosts.relay ? "the relay" : "this server"}. hortus keeps checking.`,
        )
      }
    }
  }
  applyHardBlocked(ctx)
}

export function applyHardBlocked(ctx: Ctx): void {
  const { runtime, config } = ctx
  const hosts = ownHosts(config)
  const addressesOf = (host: string | null) => runtime.resolvedHosts.get(host ?? "") ?? []
  const relay = new Set(addressesOf(hosts.relay))
  const onlyRelay = (address: string) => relay.has(address) && (config.relay.allow_private_endpoint || isPublicIp(address))
  const reached = [...addressesOf(hosts.console), ...addressesOf(hosts.probe)]
  const blocked = new Set([...localAddresses(), ...addressesOf(hosts.ssh), ...reached.filter((address) => !onlyRelay(address))])
  const edge = hosts.relay ? storedPolicy(ctx).edge_dns_targets : null
  for (const address of [...(edge?.ipv4 ?? []), ...(edge?.ipv6 ?? [])]) relay.add(canonical(address)!.toString())
  if (sameSet(blocked, runtime.hardBlocked) && sameSet(relay, runtime.relayAddresses)) return runtime.connections.reevaluate()
  runtime.hardBlocked = blocked
  runtime.relayAddresses = relay
  runtime.clearWebCache()
  runtime.connections.reevaluate()
}

const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>) => a.size === b.size && [...a].every((entry) => b.has(entry))

export function updateNetwork(ctx: Ctx, actor: UserRow, input: NetworkInput): void {
  requireSysAdmin(ctx, actor)
  const resolvers = input.dnsResolvers.map((resolver) => {
    const address = settingIp(resolver.trim())
    if (!address) throw invalid(`"${resolver}" is not an IP address. DNS resolvers must be IP addresses.`)
    return address.toString()
  })
  if (!resolvers.length) throw invalid("At least one DNS resolver is required.")
  const zones = input.internalDnsZones.map(({ zone, resolver }) => {
    const name = zoneName(zone.trim())
    if (!name) throw invalid(`"${zone}" is not a valid DNS zone.`)
    if (!parseEndpoint(resolver.trim()))
      throw invalid(`"${resolver}" is not a valid resolver. Use an IP address with an optional port, like 10.0.0.53:5353 or [fd00::53]:5353.`)
    return { zone: name, resolver: resolver.trim() }
  })
  const deny = input.egressDenyCidrs.map((cidr) => {
    const range = normalCidr(cidr.trim())
    if (!range) throw invalid(NOT_A_CIDR(cidr))
    return range
  })
  const changed = changedSettings(ctx.config.network, {
    dns_resolvers: resolvers,
    internal_dns_zones: zones,
    egress_deny_cidrs: deny,
    egress_allow_cidrs: normalizeCidrs(input.egressAllowCidrs),
  })
  editConfig(ctx, (config) => {
    config.network = { ...config.network, ...changed }
  })
  ctx.runtime.connections.reevaluate()
  ctx.embeddings.abortApiRequests()
  ctx.embeddings.wake({ clearBreaker: true })
  ctx.runtime.clearWebCache()
  ctx.runtime.broadcast("changed", {})
}

export function updateGlobalDailyUsd(ctx: Ctx, actor: UserRow, usd: number): void {
  requireSysAdmin(ctx, actor)
  if (!(Number.isFinite(usd) && usd > 0)) throw invalid("The server-wide daily limit must be greater than zero.")
  editConfig(ctx, (config) => {
    config.limits.global_daily_usd = usd
  })
  ctx.embeddings.wake({ clearBreaker: true })
  ctx.runtime.broadcast("changed", {})
}

export function setPaused(ctx: Ctx, actor: UserRow | "operator", paused: boolean): void {
  if (actor !== "operator") requireSysAdmin(ctx, actor)
  if (paused) {
    if (!existsSync(ctx.paths.paused)) closeSync(openSync(ctx.paths.paused, "w", 0o600))
    ctx.embeddings.abortApiRequests("paused")
  } else {
    rmSync(ctx.paths.paused, { force: true })
    ctx.embeddings.wake({ clearBreaker: true })
  }
  ctx.runtime.broadcast("changed", {})
}
