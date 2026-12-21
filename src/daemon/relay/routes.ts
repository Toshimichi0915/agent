import type { SiteRejection } from "../../shared/model.ts"
import type { Ctx } from "../context.ts"
import { getWorkspace, ownerProblem } from "../core/acl.ts"
import { cancelChangeRequests } from "../core/change-requests.ts"
import { emit } from "../core/notify.ts"
import { nowIso } from "../crypto.ts"
import type { RelayDomainRow, RelaySiteRow, WebSiteRow } from "../db/rows.ts"
import { ApiError } from "../errors.ts"
import { domainEvent, domainsOn, edgeAccepted, reportOnDomain, siteChanged } from "./domains.ts"
import { ProtocolViolation } from "./frames.ts"
import type { Capability, SiteRoute, SyncRoutes, SyncRoutesAck } from "./messages.ts"
import { activeEnrollment, savePolicy, storedPolicy } from "./store.ts"

const MAX_SITES = 256
const TURNS_OFF: SiteRejection[] = ["quota_exceeded", "blocked_sni", "public_requires_verification"]

export type Routes = Omit<SyncRoutes, "revision">

function mayPublish(ctx: Ctx, workspaceId: string): boolean {
  const w = getWorkspace(ctx, workspaceId)
  return !!w && !ownerProblem(ctx, w)
}

export function publishedSites(ctx: Ctx): WebSiteRow[] {
  if (!ctx.config.web.base_domain) return []
  const sites = ctx.db.all<WebSiteRow>("SELECT * FROM workspace_web_sites WHERE enabled = 1 ORDER BY created, id")
  const publishing = new Set([...new Set(sites.map((site) => site.workspace_id))].filter((id) => mayPublish(ctx, id)))
  return sites.filter((site) => publishing.has(site.workspace_id))
}

export const siteLimit = (ctx: Ctx) => Math.min(storedPolicy(ctx).max_web_sites || MAX_SITES, MAX_SITES)

export function countedSites(ctx: Ctx): WebSiteRow[] {
  const rejected = new Set(ctx.db.all<{ site_id: string }>("SELECT site_id FROM relay_sites WHERE rejection IS NOT NULL").map(({ site_id }) => site_id))
  return publishedSites(ctx).filter(({ id }) => !rejected.has(id))
}

export function requireSiteSlot(ctx: Ctx, siteId: string): void {
  if (!ctx.config.relay.enabled || !activeEnrollment(ctx)) return
  const limit = siteLimit(ctx)
  if (countedSites(ctx).filter(({ id }) => id !== siteId).length < limit) return
  const all = limit === 1 ? "the only web app" : `all ${limit} web apps`
  throw new ApiError(
    409,
    "app_limit",
    `This server already runs ${all} that it can publish through the Relay. Turn off or swap another app first, or ask a System Admin about the plan.`,
  )
}

const listedSites = (ctx: Ctx) => publishedSites(ctx).slice(0, MAX_SITES)

export function isListed(ctx: Ctx, site: WebSiteRow): boolean {
  if (!site.enabled || !mayPublish(ctx, site.workspace_id)) return false
  const { enabled } = ctx.db.get<{ enabled: number }>("SELECT COUNT(*) AS enabled FROM workspace_web_sites WHERE enabled = 1")!
  return enabled <= MAX_SITES || listedSites(ctx).some(({ id }) => id === site.id)
}

function routesOf(ctx: Ctx, sites: WebSiteRow[], capabilities: ReadonlySet<Capability>): SiteRoute[] {
  const domains = new Map(domainsOn(ctx).map((row) => [row.site_id, row]))
  return sites.map((site) => routeOf(site, capabilities, domains.get(site.id)))
}

function routeOf(site: WebSiteRow, capabilities: ReadonlySet<Capability>, domain: RelayDomainRow | undefined): SiteRoute {
  const { id, subdomain, visibility, cache_mode } = site
  const route = { site_id: id, subdomain, visibility }
  if (visibility !== "public") return route
  return {
    ...route,
    ...(cache_mode !== "static_assets" && capabilities.has("l7_public_edge") && { cache_mode }),
    ...(domain && capabilities.has("custom_domains") && { custom_domain: domain.domain, ...(domain.www_redirect && { www_redirect: true as const }) }),
  }
}

export function buildRoutes(ctx: Ctx, capabilities: ReadonlySet<Capability>): Routes {
  const { console, relay, ssh } = ctx.config
  return {
    console: { host: new URL(console.base_url).hostname, ssh_enabled: relay.ssh_enabled && ssh.listen !== null },
    web_sites: routesOf(ctx, listedSites(ctx), capabilities),
  }
}

export function exposures({ console, web_sites }: Routes): Set<string> {
  const ofSites = web_sites.flatMap(({ site_id, subdomain, visibility, custom_domain, www_redirect }) => [
    `${site_id} at ${subdomain}`,
    ...(visibility === "public" ? [`${site_id} public`] : []),
    ...(custom_domain ? [`${site_id} also at ${custom_domain}`] : []),
    ...(www_redirect ? [`${site_id} from www`] : []),
  ])
  return new Set([...(console.ssh_enabled ? ["ssh"] : []), ...ofSites])
}

export function removesExposure(before: ReadonlySet<string>, after: ReadonlySet<string>): boolean {
  return [...before].some((exposure) => !after.has(exposure))
}

export function addsDomain(before: Routes, after: Routes): boolean {
  const had = new Set(before.web_sites.map(({ custom_domain }) => custom_domain))
  return after.web_sites.some(({ custom_domain }) => custom_domain !== undefined && !had.has(custom_domain))
}

export function applyReply(ctx: Ctx, sent: Routes, reply: SyncRoutesAck, capabilities: ReadonlySet<Capability>): void {
  const routes = new Map(sent.web_sites.map((route) => [route.site_id, JSON.stringify(route)]))
  const reasons = new Map<string, SiteRejection | null>([
    ...reply.accepted.map((id) => [id, null] as const),
    ...reply.rejected.map(({ site_id, reason }) => [site_id, reason] as const),
  ])
  const answered = reply.accepted.length + reply.rejected.length
  if (answered !== routes.size || reasons.size !== routes.size || ![...routes.keys()].every((id) => reasons.has(id))) {
    throw new ProtocolViolation("its SYNC_ROUTES_ACK doesn't name each site exactly once")
  }
  const known = new Map(ctx.db.all<RelaySiteRow>("SELECT * FROM relay_sites").map((row) => [row.site_id, row.rejection]))
  const published = publishedSites(ctx)
  const listed = published.slice(0, MAX_SITES)
  const latest = routesOf(ctx, listed, capabilities)
  const unchanged = listed.filter(({ id }, i) => routes.get(id) === JSON.stringify(latest[i]))
  const accepted = new Set(unchanged.filter(({ id }) => reasons.get(id) === null).map(({ id }) => id))
  const results = unchanged.flatMap((site) => {
    const reason = reasons.get(site.id)!
    return (reason && TURNS_OFF.includes(reason)) || reason !== (known.get(site.id) ?? null) ? [{ site, reason }] : []
  })
  ctx.db.tx(() => {
    savePolicy(ctx, reply.policy)
    recordResults(ctx, [...results, ...published.slice(MAX_SITES).map((site) => ({ site, reason: "quota_exceeded" as const }))])
    if (!capabilities.has("custom_domains")) for (const domain of domainsOn(ctx)) domainEvent(ctx, domain, { event: "unavailable" })
    for (const { id, visibility } of unchanged) edgeAccepted(ctx, id, accepted.has(id) && visibility === "public" && capabilities.has("l7_public_edge"))
    for (const entry of reply.custom_domains) if (accepted.has(entry.site_id)) reportOnDomain(ctx, entry.site_id, entry.custom_domain, "reported", entry)
  })
}

function recordResults(ctx: Ctx, results: { site: WebSiteRow; reason: SiteRejection | null }[]): void {
  const refused = new Map<string, string[]>()
  for (const { site, reason } of results) {
    const off = reason !== null && TURNS_OFF.includes(reason)
    if (off)
      ctx.db.run(
        "UPDATE workspace_web_sites SET enabled = 0, revision = revision + 1, last_error = ?, updated = ? WHERE id = ?",
        `relay_${reason}`,
        nowIso(),
        site.id,
      )
    ctx.db.run(
      "INSERT INTO relay_sites (site_id, rejection) VALUES (?, ?) ON CONFLICT (site_id) DO UPDATE SET rejection = excluded.rejection",
      site.id,
      off ? null : reason,
    )
    if (off) {
      siteChanged(ctx, site)
      cancelChangeRequests(ctx, "site", site.id)
    }
    if (reason) refused.set(site.workspace_id, [...(refused.get(site.workspace_id) ?? []), site.name])
  }
  for (const [workspaceId, names] of refused) {
    const title = names.length > 3 ? `${names.slice(0, 3).join(", ")} and ${names.length - 3} more` : names.join(", ")
    emit(ctx, "web_site_relay_problem", { workspaceId, title })
  }
}
