import type { HostingRelay, RelayPlan, RelayUsage } from "../../shared/model.ts"
import type { Ctx } from "../context.ts"
import type { WebSiteRow } from "../db/rows.ts"
import { customDomainLimit, domainsOn } from "./domains.ts"
import type { Capability } from "./messages.ts"
import { countedSites, siteLimit } from "./routes.ts"
import { activeEnrollment, storedPolicy } from "./store.ts"

export function planView(ctx: Ctx): RelayPlan {
  const policy = storedPolicy(ctx)
  return {
    name: policy.plan ?? null,
    maxApps: policy.max_web_sites || null,
    publicApps: policy.allow_public_sites ?? true,
    customDomains: policy.custom_domains_allowed ?? true,
    maxCustomDomains: policy.max_custom_domains || null,
    graceUntil: policy.grace_until ?? null,
    upgradeUrl: policy.upgrade_url ?? null,
  }
}

export const usageView = (ctx: Ctx): RelayUsage => ({
  apps: { active: countedSites(ctx).length, limit: siteLimit(ctx) },
  customDomains: { active: domainsOn(ctx).length, limit: customDomainLimit(ctx) },
})

function servesAtEdge(ctx: Ctx, capability: Capability): boolean {
  const { enabled, l7_public_edge } = ctx.config.relay
  return enabled && l7_public_edge && (ctx.runtime.relay?.current?.capabilities.has(capability) ?? true)
}

export const servesPublicApps = (ctx: Ctx) => servesAtEdge(ctx, "l7_public_edge")

export function hostingRelay(ctx: Ctx, visibleWorkspaces: ReadonlySet<string>): HostingRelay | null {
  if (!activeEnrollment(ctx)) return null
  const isElsewhere = ({ workspace_id }: Pick<WebSiteRow, "workspace_id">) => !visibleWorkspaces.has(workspace_id)
  const siteOf = (id: string) => ctx.db.get<WebSiteRow>("SELECT * FROM workspace_web_sites WHERE id = ?", id)!
  return {
    isOn: ctx.config.relay.enabled,
    isConnected: !!ctx.runtime.relay?.current,
    servesPublicApps: servesPublicApps(ctx),
    servesCustomDomains: servesAtEdge(ctx, "custom_domains"),
    plan: planView(ctx),
    usage: usageView(ctx),
    elsewhere: {
      apps: countedSites(ctx).filter(isElsewhere).length,
      customDomains: domainsOn(ctx).filter(({ site_id }) => isElsewhere(siteOf(site_id))).length,
    },
  }
}
