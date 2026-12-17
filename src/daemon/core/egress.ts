import { lookup } from "node:dns/promises"
import { closeSync, existsSync, openSync, rmSync } from "node:fs"
import type { Agent } from "undici"

import type { NetworkInput } from "../../shared/api.ts"
import type { CidrRule } from "../../shared/model.ts"
import { saveConfig, splitHostPort } from "../config.ts"
import type { Ctx } from "../context.ts"
import { json } from "../db/index.ts"
import type { UserRow } from "../db/rows.ts"
import { invalid } from "../errors.ts"
import { buildPolicy, canonical, localAddresses, normalCidr, parseEndpoint, settingIp, zoneName, type EgressScope } from "../net/firewall.ts"
import { createDispatcher, type Egress } from "../net/http.ts"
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
    policy: () => buildPolicy(ctx.config.network, ctx.runtime.hardBlocked, scope(), ctx.config.web.base_domain),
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

export async function refreshHardBlocked(ctx: Ctx): Promise<void> {
  const blocked = localAddresses()
  const probe = ctx.config.web.base_domain ? `_hortus-probe.${ctx.config.web.base_domain}` : null
  const hosts = [
    new URL(ctx.config.console.base_url).hostname,
    ...(ctx.config.ssh.public_host ? [splitHostPort(ctx.config.ssh.public_host, 22)!.host] : []),
    ...(probe ? [probe] : []),
  ]
  let failed = false
  for (const host of hosts) {
    try {
      for (const { address } of await lookup(host.replace(/^\[|\]$/g, ""), { all: true })) blocked.add(canonical(address)!.toString())
    } catch {
      failed = true
      if (host === probe && !probeWarned) {
        probeWarned = true
        console.warn(
          `hortusd: ${probe} does not resolve, so web apps may not be reachable. Add a wildcard DNS record for *.${ctx.config.web.base_domain} that points at this server. hortus keeps checking.`,
        )
      }
    }
  }
  const prev = ctx.runtime.hardBlocked
  if (failed) for (const address of prev) blocked.add(address)
  ctx.runtime.hardBlocked = blocked
  if (blocked.size !== prev.size || [...blocked].some((address) => !prev.has(address))) ctx.runtime.clearWebCache()
  ctx.runtime.connections.reevaluate()
}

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
  ctx.config.network = {
    dns_resolvers: resolvers,
    internal_dns_zones: zones,
    egress_deny_cidrs: deny,
    egress_allow_cidrs: normalizeCidrs(input.egressAllowCidrs),
  }
  saveConfig(ctx.paths, ctx.config)
  ctx.runtime.connections.reevaluate()
  ctx.embeddings.abortApiRequests()
  ctx.embeddings.wake({ clearBreaker: true })
  ctx.runtime.clearWebCache()
  ctx.runtime.broadcast("changed", {})
}

export function updateGlobalDailyUsd(ctx: Ctx, actor: UserRow, usd: number): void {
  requireSysAdmin(ctx, actor)
  if (!(Number.isFinite(usd) && usd > 0)) throw invalid("The server-wide daily limit must be greater than zero.")
  ctx.config.limits.global_daily_usd = usd
  saveConfig(ctx.paths, ctx.config)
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
