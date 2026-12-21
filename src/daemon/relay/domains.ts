import { domainToUnicode } from "node:url"
import { isDeepStrictEqual } from "node:util"

import { DOMAIN_PROOF_PREFIX, wwwAlias } from "../../shared/domains.ts"
import type {
  CustomDomain,
  CustomDomainStatus,
  DomainError,
  DomainRecords,
  EdgeState,
  ObservedDns,
  RelayDnsTargets,
  RoutedDomain,
  SiteRelay,
} from "../../shared/model.ts"
import { addressErrorText, domainErrorText, RELAY_SETTING_LABELS, wwwErrorText } from "../../shared/wording.ts"
import type { Ctx } from "../context.ts"
import { atMost, DAY_MS } from "../core/alerts.ts"
import { emit } from "../core/notify.ts"
import { json } from "../db/index.ts"
import type { RelayDomainRow, RelaySiteRow, WebSiteRow } from "../db/rows.ts"
import { certificateView } from "./certificates.ts"
import { domainProof } from "./identity.ts"
import type { EdgeTlsStatus, Observed, ObservedWww, Reply } from "./messages.ts"
import { activeEnrollment, storedPolicy } from "./store.ts"

const MAX_CUSTOM_DOMAINS = 48
const CERTIFICATE_ERRORS: DomainError[] = ["caa_forbidden", "acme_failed", "acme_rate_limited", "txt_expiring"]
const NOT_SERVED = "The Relay doesn't serve custom domains for this server at the moment"

type LocalEvent = "app_off" | "app_private" | "app_public" | "paused" | "resumed" | "unavailable"
type ReportEvent = "reported" | "observed"
export type DomainEvent = LocalEvent | ReportEvent
type Next = Partial<Record<LocalEvent, CustomDomainStatus> & { reported: "as reported"; observed: "unchanged" }>

const on: Next = {
  paused: "paused_manually",
  app_off: "paused_disabled",
  app_private: "paused_private",
  unavailable: "paused_disabled",
  reported: "as reported",
  observed: "unchanged",
}
const stopped: Next = { resumed: "pending_dns" }

const NEXT_STATUS: Record<CustomDomainStatus, Next> = {
  pending_dns: on,
  provisioning_tls: on,
  active: on,
  paused_quota: stopped,
  blocked: stopped,
  error: stopped,
  paused_disabled: { ...stopped, paused: "paused_manually", app_public: "pending_dns", app_private: "paused_private" },
  paused_private: { ...stopped, paused: "paused_manually", app_public: "pending_dns", app_off: "paused_disabled", unavailable: "paused_disabled" },
  paused_manually: stopped,
}

export const isOn = (status: CustomDomainStatus) => NEXT_STATUS[status] === on

type Check = Omit<Reply<"CUSTOM_DOMAIN_VERIFY">, "ok" | "site_id" | "custom_domain" | "observed"> & { observed: Observed | null }
type InBoth = "status" | "www_status" | "error" | "www_error"
export type Report = Pick<Check, InBoth> & Partial<Omit<Check, InBoth>>
export type Happened = { event: LocalEvent } | { event: ReportEvent; report: Report }

const NOTHING_KNOWN = {
  error: null,
  www_error: null,
  message: null,
  cert_not_after: null,
  observed: null,
  observed_www: null,
  checked_at: null,
}

export const newDomain = (named: Pick<RelayDomainRow, "site_id" | "domain" | "www_redirect">, status: CustomDomainStatus): RelayDomainRow => ({
  site_id: named.site_id,
  domain: named.domain,
  www_redirect: named.www_redirect,
  status,
  www_status: isOn(status) && named.www_redirect ? "pending_dns" : "disabled",
  ...NOTHING_KNOWN,
})

export function nextDomain(row: RelayDomainRow, happened: Happened): RelayDomainRow {
  const next = NEXT_STATUS[row.status][happened.event]
  if (!next) return row
  if (happened.event === "observed") return { ...row, ...observations(row, happened.report) }
  if (happened.event === "reported") return asReported(row, happened.report)
  return newDomain(row, next as CustomDomainStatus)
}

function asReported(row: RelayDomainRow, report: Report): RelayDomainRow {
  const { status, error } = report
  const reportedWww = report.www_status === "unknown" ? row.www_status : report.www_status
  const www_status = row.www_redirect && isOn(status) ? reportedWww : "disabled"
  const www_error = www_status === "disabled" ? null : report.www_error
  const same = row.status === status && row.error === error && row.www_status === www_status && row.www_error === www_error
  return {
    ...row,
    status,
    error,
    www_status,
    www_error,
    message: report.message === undefined && same ? row.message : (report.message ?? null),
    cert_not_after: status === "active" ? (report.cert_not_after ?? row.cert_not_after) : null,
    ...observations({ ...row, www_status }, report),
    checked_at: report.checked_at ?? row.checked_at,
  }
}

const observations = (row: RelayDomainRow, { observed, observed_www }: Report) => ({
  observed: observed ? JSON.stringify(observed) : row.observed,
  observed_www: row.www_status === "disabled" ? null : observed_www ? JSON.stringify(observed_www) : row.observed_www,
})

type StoredDomain = Omit<RelayDomainRow, "error"> & { error: DomainError | "paused_manually" | null }
const asStored = (row: RelayDomainRow): StoredDomain =>
  row.status === "paused_manually" ? { ...row, status: "paused_disabled", error: "paused_manually" } : row
const asRead = ({ error, ...row }: StoredDomain): RelayDomainRow =>
  error === "paused_manually" ? { ...row, status: "paused_manually", error: null } : { ...row, error }

const storedDomains = (ctx: Ctx, where: string, ...values: string[]) =>
  ctx.db.all<StoredDomain>(`SELECT * FROM relay_domains WHERE ${where}`, ...values).map(asRead)
export const domainOf = (ctx: Ctx, siteId: string) => storedDomains(ctx, "site_id = ?", siteId)[0]
export const domainNamed = (ctx: Ctx, name: string) => storedDomains(ctx, "domain = ?", name)[0]
export const domainsOn = (ctx: Ctx) => storedDomains(ctx, "TRUE").filter(({ status }) => isOn(status))

export function leadsTo(ctx: Ctx, name: string, siteId: string): boolean {
  const domain = domainNamed(ctx, name)
  return domain?.site_id === siteId && isOn(domain.status)
}

export const unicodeName = (name: string) => domainToUnicode(name) || name

export function saveDomain(ctx: Ctx, domain: RelayDomainRow): void {
  const row = asStored(domain)
  const columns = Object.keys(row) as (keyof RelayDomainRow)[]
  ctx.db.tx(() =>
    ctx.db.run(
      `INSERT INTO relay_domains (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})
       ON CONFLICT (site_id) DO UPDATE SET ${columns.map((column) => `${column} = excluded.${column}`).join(", ")}`,
      ...columns.map((column) => row[column]),
    ),
  )
}

export function customDomainLimit(ctx: Ctx): number {
  const { custom_domains_allowed, max_custom_domains } = storedPolicy(ctx)
  return custom_domains_allowed === false ? 0 : Math.min(max_custom_domains || MAX_CUSTOM_DOMAINS, MAX_CUSTOM_DOMAINS)
}

export function whyUnavailable(ctx: Ctx, siteId: string): string | null {
  const { relay } = ctx.config
  if (!relay.enabled || !activeEnrollment(ctx))
    return "Custom domains need a Relay, and this server doesn't use one. Ask a System Admin to set up a Relay first."
  const connection = ctx.runtime.relay?.current
  if (!relay.l7_public_edge) {
    return `Custom domains work only while the Relay may serve public apps. Ask a System Admin to turn on “${RELAY_SETTING_LABELS.publicApps}” in the Relay settings.`
  }
  if (connection && !connection.capabilities.has("custom_domains")) return `${NOT_SERVED}. Ask a System Admin to check the Relay settings.`
  const limit = customDomainLimit(ctx)
  if (limit === 0) return "The Relay's plan doesn't include custom domains. Ask a System Admin about the plan."
  if (domainsOn(ctx).filter(({ site_id }) => site_id !== siteId).length < limit) return null
  return `This server already uses all ${limit} custom domains that it can have on the Relay. Pause or remove one first, or ask a System Admin about the plan.`
}

export function domainEvent(ctx: Ctx, row: RelayDomainRow, happened: Happened): void {
  const next = nextDomain(row, happened)
  const byRelay = happened.event === "reported" || happened.event === "unavailable"
  if (!isDeepStrictEqual(next, { ...row })) {
    ctx.db.tx(() => {
      saveDomain(ctx, next)
      if (byRelay) tellOfStop(ctx, row, next)
    })
  }
  if (happened.event !== "reported" || !isOn(next.status)) return
  tellOfCertificate(ctx, row.site_id, row.domain, next.error, domainErrorText)
  tellOfCertificate(ctx, row.site_id, wwwAlias(row.domain), next.www_error, domainErrorText)
}

function tellOfStop(ctx: Ctx, before: RelayDomainRow, after: RelayDomainRow): void {
  const { site_id, domain, status, error, www_status, www_error } = after
  if (isOn(before.status) && !isOn(status)) {
    const text = error ? domainErrorText(error) : `${whyUnavailable(ctx, "") ?? `${NOT_SERVED}.`} This one is paused until you activate it again.`
    tellOnceADay(ctx, site_id, domain, error ?? status, text)
  }
  if (before.www_status !== "error" && www_status === "error" && www_error) tellOnceADay(ctx, site_id, wwwAlias(domain), www_error, wwwErrorText(www_error))
}

function tellOfCertificate(ctx: Ctx, siteId: string, name: string, error: DomainError | null, textOf: (error: DomainError) => string): void {
  if (error && CERTIFICATE_ERRORS.includes(error)) tellOnceADay(ctx, siteId, name, "certificate", textOf(error))
}

function tellOnceADay(ctx: Ctx, siteId: string, name: string, about: string, text: string): void {
  atMost(ctx, "day", `address:${name}:${about}`, () => {
    ctx.db.run("DELETE FROM relay_alerts WHERE key GLOB 'address:*' AND sent < ?", new Date(Date.now() - DAY_MS).toISOString())
    const site = ctx.db.get<WebSiteRow>("SELECT * FROM workspace_web_sites WHERE id = ?", siteId)!
    emit(ctx, "web_address_problem", { workspaceId: site.workspace_id, title: `${site.name} (${unicodeName(name)}): ${text}` })
  })
}

const isOpen = ({ enabled, visibility }: WebSiteRow) => !!enabled && visibility === "public"
const openSite = (ctx: Ctx, siteId: string) =>
  ctx.db.get<WebSiteRow>("SELECT * FROM workspace_web_sites WHERE id = ? AND enabled = 1 AND visibility = 'public'", siteId)

export function siteChanged(ctx: Ctx, before: WebSiteRow): void {
  const site = ctx.db.get<WebSiteRow>("SELECT * FROM workspace_web_sites WHERE id = ?", before.id)!
  if (site.subdomain !== before.subdomain || !isOpen(site)) saveEdge(ctx, site.id, NO_EDGE)
  const domain = domainOf(ctx, site.id)
  if (!domain) return
  if (!site.enabled) domainEvent(ctx, domain, { event: "app_off" })
  else if (site.visibility === "private") domainEvent(ctx, domain, { event: "app_private" })
  else if (!isOpen(before)) domainEvent(ctx, domain, { event: whyUnavailable(ctx, site.id) ? "unavailable" : "app_public" })
}

export function reportOnDomain(ctx: Ctx, siteId: string, name: string, event: ReportEvent, report: Report): void {
  const domain = openSite(ctx, siteId) && domainOf(ctx, siteId)
  if (domain?.domain === name) domainEvent(ctx, domain, { event, report })
}

type Edge = Pick<RelaySiteRow, Extract<keyof RelaySiteRow, `edge_${string}`>>
const NO_EDGE: Edge = { edge_status: null, edge_error: null, edge_message: null, edge_cert_not_after: null }

const siteOnRelay = (ctx: Ctx, siteId: string) => ctx.db.get<RelaySiteRow>("SELECT * FROM relay_sites WHERE site_id = ?", siteId)

function saveEdge(ctx: Ctx, siteId: string, edge: Edge): void {
  const columns = Object.keys(NO_EDGE) as (keyof Edge)[]
  const known = siteOnRelay(ctx, siteId)
  if (columns.every((column) => (known?.[column] ?? null) === edge[column])) return
  ctx.db.tx(() =>
    ctx.db.run(
      `INSERT INTO relay_sites (site_id, ${columns.join(", ")}) VALUES (?, ${columns.map(() => "?").join(", ")})
       ON CONFLICT (site_id) DO UPDATE SET ${columns.map((column) => `${column} = excluded.${column}`).join(", ")}`,
      siteId,
      ...columns.map((column) => edge[column]),
    ),
  )
}

export function edgeAccepted(ctx: Ctx, siteId: string, atEdge: boolean): void {
  if (!atEdge) saveEdge(ctx, siteId, NO_EDGE)
  else if (!siteOnRelay(ctx, siteId)?.edge_status) saveEdge(ctx, siteId, { ...NO_EDGE, edge_status: "provisioning_tls" })
}

export function applyStatus(ctx: Ctx, update: EdgeTlsStatus): void {
  if (update.hostname_kind === "custom_domain") return reportOnDomain(ctx, update.site_id, update.hostname, "reported", update)
  const site = openSite(ctx, update.site_id)
  if (!site || update.hostname !== `${site.subdomain}.${ctx.config.web.base_domain}`) return
  const isActive = update.status === "active"
  const known = siteOnRelay(ctx, site.id)
  saveEdge(ctx, site.id, {
    edge_status: update.status,
    edge_error: update.error,
    edge_message: update.message,
    edge_cert_not_after: isActive ? (update.cert_not_after ?? known?.edge_cert_not_after ?? null) : null,
  })
  tellOfCertificate(ctx, site.id, update.hostname, update.error, addressErrorText)
}

const observedDns = ({ cname, a, aaaa, unexpected_ips, caa_warning }: ObservedWww): ObservedDns => ({
  cname,
  a,
  aaaa,
  unexpectedIps: unexpected_ips,
  caaWarning: caa_warning,
})

const NO_TARGETS: RelayDnsTargets = { cnameTarget: null, ipv4: [], ipv6: [], acmeAccountUri: null, caaIdentities: [] }

export function dnsTargets(ctx: Ctx): RelayDnsTargets | null {
  const targets = storedPolicy(ctx).edge_dns_targets
  if (!targets) return null
  const { cname_target, ipv4, ipv6, acme_account_uri, caa_identities } = targets
  return { cnameTarget: cname_target, ipv4, ipv6, acmeAccountUri: acme_account_uri, caaIdentities: caa_identities }
}

const routedDomain = (row: RelayDomainRow): RoutedDomain => ({
  domain: row.domain,
  unicodeDomain: unicodeName(row.domain),
  wwwRedirect: !!row.www_redirect,
  status: row.status,
  wwwStatus: row.www_status,
  error: row.error,
  wwwError: row.www_error,
  message: row.message,
  certNotAfter: row.cert_not_after,
  checkedAt: row.checked_at,
})

export const domainRecords = (ctx: Ctx, domain: string, publicKey: string): DomainRecords => ({
  ...(dnsTargets(ctx) ?? NO_TARGETS),
  txt: { name: `${DOMAIN_PROOF_PREFIX}${domain}`, value: domainProof(publicKey, domain) },
})

function domainView(ctx: Ctx, row: RelayDomainRow, publicKey: string): CustomDomain {
  const observed = row.observed && json<Observed>(row.observed)
  return {
    ...routedDomain(row),
    observed: observed ? { ...observedDns(observed), txtMatched: observed.txt_matched } : null,
    observedWww: row.observed_www ? observedDns(json<ObservedWww>(row.observed_www)) : null,
    dns: domainRecords(ctx, row.domain, publicKey),
  }
}

const edgeView = (site: RelaySiteRow | undefined): EdgeState | null =>
  site?.edge_status ? { status: site.edge_status, error: site.edge_error, message: site.edge_message, certNotAfter: site.edge_cert_not_after } : null

export function siteRouting(ctx: Ctx, siteId: string): { rejected: SiteRelay["rejected"]; edge: EdgeState | null; customDomain: RoutedDomain | null } {
  const site = siteOnRelay(ctx, siteId)
  const domain = domainOf(ctx, siteId)
  return { rejected: site?.rejection ?? null, edge: edgeView(site), customDomain: domain ? routedDomain(domain) : null }
}

export function siteRelay(ctx: Ctx, { id, subdomain }: Pick<WebSiteRow, "id" | "subdomain">): SiteRelay | null {
  const domain = domainOf(ctx, id)
  const enrollment = activeEnrollment(ctx)
  const { relay, web } = ctx.config
  if (!enrollment || (!relay.enabled && !domain)) return null
  const site = siteOnRelay(ctx, id)
  return {
    rejected: site?.rejection ?? null,
    edge: edgeView(site),
    certificate: relay.enabled && web.base_domain && !site?.edge_status ? certificateView(ctx, `${subdomain}.${web.base_domain}`) : null,
    customDomain: domain ? domainView(ctx, domain, enrollment.public_key) : null,
  }
}
