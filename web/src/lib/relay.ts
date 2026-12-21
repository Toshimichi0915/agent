import { addressErrorText, certificateErrorReason, certificateErrorText } from "@shared/wording"
import type { Tone } from "@/components/shared"
import { calendarDate, isPast, relTime } from "./format"
import { isWorkspaceAdmin } from "./perms"
import type {
  CacheMode,
  CustomDomainStatus,
  HostingRelay,
  ID,
  RelayCertificate,
  RelayPlan,
  RelayUsage,
  RelayView,
  RoutedDomain,
  Snapshot,
  WebSite,
  WwwStatus,
} from "./types"
import { shortUrl } from "./web"

export type Status = { tone: Tone; label: string; detail: string; busy?: boolean }

export const isValid = ({ validUntil }: RelayCertificate) => !!validUntil && !isPast(validUntil)

const nextTry = (iso: string | null) => (iso && !isPast(iso) ? `hortus tries again ${relTime(iso)}.` : "hortus is about to try again.")
const ONCE_CONNECTED = "hortus tries again once it is connected to the Relay."

export function certificateStatus(certificate: RelayCertificate, isConnected: boolean, forSystemAdmin: boolean): Status {
  const { validUntil, isOrdering, error, retryAt } = certificate
  const isWorking = isValid(certificate)
  if (error && !isOrdering) {
    const next = isConnected ? nextTry(retryAt) : ONCE_CONNECTED
    const failure = forSystemAdmin ? `${certificateErrorText(error)} ${next}` : `${certificateErrorReason(error)} ${next} If this lasts, ask a System Admin.`
    return isWorking
      ? { tone: "amber", label: "Renewal failed", detail: `${failure} The current certificate works until ${calendarDate(validUntil!)}.` }
      : { tone: "rose", label: "No certificate", detail: failure }
  }
  if (isWorking) return { tone: "emerald", label: "Ready", detail: `Certificate valid until ${calendarDate(validUntil!)}. hortus renews it by itself.` }
  if (isOrdering) return { tone: "sky", label: "Getting a certificate", detail: "This usually takes less than a minute.", busy: true }
  const isWaiting = isConnected && !!retryAt && !isPast(retryAt)
  return {
    tone: "neutral",
    label: "No certificate yet",
    detail: isWaiting
      ? `hortus was interrupted while it was getting one. ${nextTry(retryAt)}`
      : "hortus gets one by itself while it is connected to the Relay.",
  }
}

export function connectionStatus({ endpoint, consoleHost, enabled, connectedSince, problem, certificates: [consoleCertificate] }: RelayView): Status {
  const address = `https://${consoleHost}`
  if (!enabled) return { tone: "amber", label: "Restart required", detail: `This server uses ${endpoint} as soon as hortusd is restarted.` }
  if (connectedSince) {
    return consoleCertificate && isValid(consoleCertificate)
      ? {
          tone: "emerald",
          label: "Connected (WebSocket)",
          detail: `Connected over an encrypted WebSocket. People can open the Console from anywhere at ${address}.`,
        }
      : {
          tone: "amber",
          label: "Connected, but not ready",
          detail: `Nobody can open the Console through the Relay at ${address} yet, because it has no certificate.`,
        }
  }
  return problem
    ? {
        tone: "rose",
        label: "Disconnected",
        detail: "Offline from the Relay. Nobody can reach this server through it until hortus is connected again. It keeps trying by itself.",
      }
    : { tone: "sky", label: "Connecting…", detail: "Establishing an encrypted tunnel to the Relay and syncing routes.", busy: true }
}

export const needsAttention = ({ enabled, connectedSince, problem, restart, terms, plan, blocked, certificates }: RelayView) =>
  !!restart ||
  (enabled &&
    ((!connectedSince && !!problem) ||
      !!terms ||
      !!plan.graceUntil ||
      !plan.publicApps ||
      blocked.addresses.length + blocked.domains.length > 0 ||
      certificates.some(({ error }) => error)))

export type PillStatus = Omit<Status, "detail">

const SETTING_UP: PillStatus = { tone: "sky", label: "Setting up HTTPS…", busy: true }

export function addressStatus(site: WebSite, relay: HostingRelay | null, forSystemAdmin: boolean): Status | null {
  if (!relay?.isOn || !site.enabled || !site.relay || site.relay.rejected) return null
  const { edge, certificate } = site.relay
  if (!edge) return certificate && localStatus(certificate, relay.isConnected, forSystemAdmin)
  const isActive = edge.status === "active"
  if (edge.error) {
    return {
      tone: isActive ? "amber" : "rose",
      label: isActive ? "HTTPS renewal failed" : "HTTPS error",
      detail: `${addressErrorText(edge.error)}${edge.message ? ` The Relay says: ${edge.message}` : ""}`,
    }
  }
  if (!isActive) return { ...SETTING_UP, detail: "The Relay is requesting an HTTPS certificate for this public address." }
  const until = edge.certNotAfter ? ` It is valid until ${calendarDate(edge.certNotAfter)}.` : ""
  return { tone: "emerald", label: "HTTPS ready", detail: `Protected by an automatic ECDSA P-384 HTTPS certificate on the Relay edge.${until}` }
}

function localStatus(certificate: RelayCertificate, isConnected: boolean, forSystemAdmin: boolean): Status {
  const { tone, detail } = certificateStatus(certificate, isConnected, forSystemAdmin)
  if (tone === "rose") return { tone, label: "HTTPS error", detail }
  if (tone === "amber") return { tone, label: "HTTPS renewal failed", detail }
  if (tone === "emerald") {
    const until = calendarDate(certificate.validUntil!)
    return { tone, label: "HTTPS ready", detail: `End-to-end encrypted with a certificate that is stored on your server. It is valid until ${until}.` }
  }
  return isConnected ? { ...SETTING_UP, detail } : { tone: "neutral", label: "HTTPS not ready", detail }
}

const DOMAIN_STATUS: Record<CustomDomainStatus, PillStatus> = {
  pending_dns: { tone: "amber", label: "Waiting for DNS" },
  provisioning_tls: SETTING_UP,
  active: { tone: "emerald", label: "HTTPS active" },
  paused_quota: { tone: "amber", label: "Paused (limit reached)" },
  paused_private: { tone: "neutral", label: "Paused (private app)" },
  paused_disabled: { tone: "neutral", label: "Paused" },
  paused_manually: { tone: "neutral", label: "Paused" },
  blocked: { tone: "rose", label: "Blocked" },
  error: { tone: "rose", label: "Needs attention" },
}

export function domainStatus({ status, error }: RoutedDomain, relay: Pick<HostingRelay, "isOn" | "isConnected"> | null): PillStatus {
  if (!relay?.isOn) return { tone: "neutral", label: "Relay is off" }
  if (status === "active" && !relay.isConnected) return { tone: "amber", label: "Not reachable" }
  if (status === "active" && error) return { tone: "amber", label: "Needs attention" }
  if (status === "provisioning_tls" && error) return { tone: "rose", label: "HTTPS error" }
  return DOMAIN_STATUS[status]
}

const WWW_STATUS: Record<Exclude<WwwStatus, "disabled">, PillStatus> = {
  pending_dns: { tone: "amber", label: "Waiting for DNS" },
  provisioning_tls: SETTING_UP,
  active: { tone: "emerald", label: "Redirecting" },
  error: { tone: "rose", label: "Needs attention" },
}

export function wwwStatus(
  { wwwRedirect, wwwStatus: status, wwwError, status: main }: RoutedDomain,
  relay: Pick<HostingRelay, "isOn"> | null,
): PillStatus | null {
  if (!relay?.isOn || !wwwRedirect || status === "disabled" || !isDomainOn(main)) return null
  if (status === "active" && wwwError) return { tone: "amber", label: "Needs attention" }
  if (status === "provisioning_tls" && wwwError) return { tone: "rose", label: "HTTPS error" }
  return WWW_STATUS[status]
}

const isAccepted = (status: CustomDomainStatus | WwwStatus) => status === "active" || status === "provisioning_tls"

export const isDomainOn = (status: CustomDomainStatus) => status === "pending_dns" || isAccepted(status)

export const isChecking = ({ status, wwwStatus }: RoutedDomain) => status === "pending_dns" || (isAccepted(status) && wwwStatus === "pending_dns")

const canActivate = ({ enabled, visibility }: WebSite, { status }: RoutedDomain) => enabled && visibility === "public" && !isDomainOn(status)

export const planLabel = ({ name }: RelayPlan) => (name === "free" ? "Free plan" : name === "oss" ? "Self-hosted" : name ? "Paid plan" : null)

export const hasPlan = ({ name }: RelayPlan) => !!name && name !== "oss"

export const isFull = ({ active, limit }: { active: number; limit: number }) => active >= limit

export type Swap = { id: ID; name: string; workspace: string; host: string; pauses: string | null }
export type LimitReached<T> = { active: number; limit: number; plan: string | null; upgradeUrl: string | null; mine: T[]; others: number }

function limitReached<T>(relay: HostingRelay, kind: keyof RelayUsage, mine: T[]): LimitReached<T> {
  const { active, limit } = relay.usage[kind]
  return { active, limit, plan: planLabel(relay.plan), upgradeUrl: relay.plan.upgradeUrl, mine, others: Math.max(0, active - mine.length) }
}

function administeredSites(db: Snapshot): { site: WebSite; workspace: string }[] {
  const administered = new Map(db.workspaces.filter((w) => isWorkspaceAdmin(db, db.me, w)).map((w) => [w.id, w.name]))
  return db.webSites.flatMap((site) => (administered.has(site.workspaceId) ? [{ site, workspace: administered.get(site.workspaceId)! }] : []))
}

export function appLimitReached(db: Snapshot): LimitReached<Swap> | null {
  const { relay } = db.webHosting
  if (!relay?.isOn || !isFull(relay.usage.apps)) return null
  const mine = administeredSites(db)
    .filter(({ site }) => site.enabled && !site.relay?.rejected)
    .map(({ site, workspace }) => {
      const domain = site.relay?.customDomain
      return {
        id: site.id,
        name: site.name,
        workspace,
        host: site.customAddress?.unicodeDomain ?? shortUrl(site.url ?? site.subdomain),
        pauses: domain && isDomainOn(domain.status) ? domain.unicodeDomain : null,
      }
    })
  return limitReached(relay, "apps", mine)
}

type PausableDomain = { siteId: ID; app: string; workspace: string; domain: string }

export function domainLimitReached(db: Snapshot): LimitReached<PausableDomain> | null {
  const { relay } = db.webHosting
  if (!relay?.isOn || !isFull(relay.usage.customDomains)) return null
  const mine = administeredSites(db).flatMap(({ site, workspace }) => {
    const domain = site.relay?.customDomain
    return domain && isDomainOn(domain.status) ? [{ siteId: site.id, app: site.name, workspace, domain: domain.unicodeDomain }] : []
  })
  return limitReached(relay, "customDomains", mine)
}

export function pausedApps(sites: WebSite[], relay: HostingRelay): WebSite[] {
  const { active, limit } = relay.usage.apps
  return sites
    .filter((site) => !site.enabled && site.lastError === "relay_quota_exceeded" && !needsVerification(site, relay))
    .slice(0, Math.max(0, limit - active))
}

export function pausedDomains(sites: WebSite[], relay: HostingRelay): WebSite[] {
  const { active, limit } = relay.usage.customDomains
  if (!relay.servesPublicApps || !relay.servesCustomDomains || !relay.plan.customDomains) return []
  return sites
    .filter((site) => {
      const domain = site.relay?.customDomain
      return !!domain && canActivate(site, domain) && (domain.status === "paused_quota" || domain.status === "paused_disabled")
    })
    .slice(0, Math.max(0, limit - active))
}

export const isAtEdge = ({ visibility }: Pick<WebSite, "visibility">, relay: HostingRelay | null) =>
  visibility === "public" && !!relay?.isOn && relay.servesPublicApps

export const needsVerification = ({ visibility }: Pick<WebSite, "visibility">, relay: HostingRelay | null) =>
  visibility === "public" && !!relay?.isOn && !relay.plan.publicApps

export const CACHE_MODE: Record<CacheMode, { label: string; short: string; description: string }> = {
  static_assets: {
    label: "Static assets (Recommended)",
    short: "Caches static assets",
    description:
      "Automatically caches JS, CSS, images, and fonts while honoring your app's Cache-Control headers. Never caches responses with cookies or private headers.",
  },
  respect_origin: {
    label: "Follow app headers only",
    short: "Follows app headers",
    description: "Only caches responses when your app sends explicit Cache-Control or Expires headers. No automatic asset caching.",
  },
  bypass: {
    label: "No edge cache",
    short: "Cache off",
    description: "Sends every request straight to your app. Still includes HTTP/3, Brotli/gzip compression, and traffic limits.",
  },
}
