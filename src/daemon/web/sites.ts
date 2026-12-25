import { randomInt } from "node:crypto"
import { isDeepStrictEqual } from "node:util"

import type { WebSiteInput } from "../../shared/api.ts"
import { asciiDomain, customDomainProblem, MAX_HOST_NAME, wwwAlias } from "../../shared/domains.ts"
import type {
  ApprovalPayload,
  CacheMode,
  CloudflareApplied,
  CloudflarePlan,
  DomainRecords,
  Settings,
  SiteProcess,
  WebHosting,
  WebSite,
  WebSiteSpec,
} from "../../shared/model.ts"
import { commandProblem, cwdProblem, generatedSubdomain, portProblem, siteNameProblem, subdomainProblem } from "../../shared/web.ts"
import { webErrorText } from "../../shared/wording.ts"
import { splitHostPort } from "../config.ts"
import type { Ctx } from "../context.ts"
import { accessibleWorkspace, administeredWorkspace, getLabeled, getWorkspace, isWorkspaceAdmin, sandboxWorkspace, usable } from "../core/acl.ts"
import { applyChange, cancelChangeRequests, onlySwitchesOff, type ApprovedChange } from "../core/change-requests.ts"
import { emit } from "../core/notify.ts"
import { envCollision } from "../core/resources.ts"
import { voidApproval } from "../core/sessions.ts"
import { newId, nowIso } from "../crypto.ts"
import { json } from "../db/index.ts"
import type { CredentialRow, UserRow, WebSiteRow, WorkspaceRow } from "../db/rows.ts"
import { ApiError, conflict, invalid, notFound } from "../errors.ts"
import { checkedToken, readPlan, writePlan, type Wanted } from "../relay/cloudflare.ts"
import {
  domainEvent,
  domainNamed,
  domainOf,
  domainRecords,
  isOn,
  newDomain,
  saveDomain,
  siteChanged,
  siteRelay,
  unicodeName,
  whyUnavailable,
} from "../relay/domains.ts"
import { hostingRelay } from "../relay/plan.ts"
import { notConnected } from "../relay/purges.ts"
import { requireSiteSlot } from "../relay/routes.ts"
import { activeEnrollment, wantPurge } from "../relay/store.ts"
import { siteUrl } from "./auth.ts"
import { closeWebStreams, enabledSites, forgetLogs, readLog, restartSiteProcess, startOrPush, stopWebVm, webLock, webVmOf } from "./sandbox.ts"

const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789"
const shortId = () => Array.from({ length: 6 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("")

export type SiteFields = Omit<
  WebSiteRow,
  "id" | "workspace_id" | "created_by_user_id" | "enabled" | "last_error" | "created" | "updated" | "sign_in_epoch" | "revision"
>

const hostingOff = () => new ApiError(409, "hosting_off", webErrorText("hosting_off"))

export function requireHosting(ctx: Ctx): void {
  if (!ctx.config.web.base_domain) throw hostingOff()
}

export function getSite(ctx: Ctx, siteId: string): WebSiteRow | undefined {
  return ctx.db.get<WebSiteRow>("SELECT * FROM workspace_web_sites WHERE id = ?", siteId)
}

export function findSite(ctx: Ctx, workspaceId: string, ref: string): WebSiteRow | undefined {
  return ctx.db.get<WebSiteRow>(
    "SELECT * FROM workspace_web_sites WHERE workspace_id = ? AND (id = ? OR name = ?) ORDER BY id = ? DESC LIMIT 1",
    workspaceId,
    ref,
    ref,
    ref,
  )
}

export function normalizeCwd(cwd: string): string {
  const trimmed = cwd
    .trim()
    .replace(/^\.\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\/{2,}/g, "/")
  return trimmed || "."
}

export function checkSite(ctx: Ctx, w: WorkspaceRow, input: WebSiteInput, existing?: WebSiteRow): SiteFields {
  const name = input.name.trim()
  const cwd = normalizeCwd(input.cwd)
  for (const problem of [siteNameProblem(name), commandProblem(input.command), portProblem(input.port), cwdProblem(cwd), subdomainProblem(input.subdomain)]) {
    if (problem) throw invalid(problem)
  }
  const others = ctx.db.all<WebSiteRow>("SELECT * FROM workspace_web_sites WHERE workspace_id = ? AND id != ?", w.id, existing?.id ?? "")
  if (!existing && others.length >= ctx.config.web.max_sites_per_workspace) {
    throw conflict(`A workspace can have at most ${ctx.config.web.max_sites_per_workspace} web apps. Delete one you no longer need first.`)
  }
  if (others.some((other) => other.name === name)) throw conflict(`This workspace already has an app named ${name}. Choose another name.`)
  const port = others.find((other) => other.port === input.port)
  if (port) throw conflict(`The app ${port.name} already uses port ${input.port}. Choose another port.`)
  let subdomain = input.subdomain || existing?.subdomain || generatedSubdomain(name, shortId())
  const taken = (candidate: string) => !!ctx.db.get("SELECT 1 FROM workspace_web_sites WHERE subdomain = ? AND id != ?", candidate, existing?.id ?? "")
  if (input.subdomain && taken(subdomain))
    throw conflict(`The address ${subdomain} is already used by another app on this server. Choose another, or ask a System Admin which app has it.`)
  while (taken(subdomain)) subdomain = generatedSubdomain(name, shortId())
  const base = ctx.config.web.base_domain
  const length = base ? `${subdomain}.${base}`.length : 0
  if (length > MAX_HOST_NAME) {
    throw invalid(`This app's full address would be ${length} characters long, but a host name can have at most ${MAX_HOST_NAME}. Choose a shorter address.`)
  }
  const credentialIds = [...new Set(input.credentialIds)]
  checkCredentials(ctx, w, credentialIds)
  return {
    name,
    subdomain,
    command: input.command,
    port: input.port,
    cwd,
    visibility: input.visibility,
    credential_ids: JSON.stringify(credentialIds),
    cache_mode: input.cacheMode ?? existing?.cache_mode ?? "static_assets",
  }
}

export function checkCredentials(ctx: Ctx, w: WorkspaceRow, credentialIds: string[]): void {
  for (const id of credentialIds) {
    const row = ctx.db.get<CredentialRow>("SELECT * FROM credentials WHERE id = ?", id)
    if (!row) throw invalid("One of the chosen credentials no longer exists. Refresh the page and choose again.")
    if (row.kind !== "env") throw invalid(`${row.name} is a browser sign-in. Web apps can only use credentials that set environment variables.`)
    if (!usable(ctx, w, "credential", id))
      throw conflict(`${row.name} is not turned on for this workspace. A Workspace Admin can turn it on under Credentials first.`)
  }
  const clash = envCollision(ctx, credentialIds)
  if (clash) throw conflict(`Credentials ${clash.names[0]} and ${clash.names[1]} both set ${clash.key}, so one app can't use both.`)
}

function insertSite(ctx: Ctx, w: WorkspaceRow, createdBy: string, fields: SiteFields, enabled: boolean): string {
  const id = newId("site")
  const now = nowIso()
  ctx.db.run(
    "INSERT INTO workspace_web_sites (id, workspace_id, created_by_user_id, name, subdomain, command, port, cwd, visibility, credential_ids, cache_mode, enabled, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    id,
    w.id,
    createdBy,
    fields.name,
    fields.subdomain,
    fields.command,
    fields.port,
    fields.cwd,
    fields.visibility,
    fields.credential_ids,
    fields.cache_mode,
    enabled ? 1 : 0,
    now,
    now,
  )
  return id
}

export type Switch = { enabled: boolean; swapSiteId?: string }

function takeSlot(ctx: Ctx, actor: UserRow, siteId: string, swapSiteId: string | undefined): void {
  if (swapSiteId === siteId) throw invalid("Choose another app to turn off in exchange for this one.")
  if (swapSiteId) turnOff(ctx, administeredSite(ctx, actor, swapSiteId).site)
  requireSiteSlot(ctx, siteId)
}

export async function addSite(
  ctx: Ctx,
  w: WorkspaceRow,
  actor: UserRow,
  input: WebSiteInput,
  { enabled, swapSiteId }: Switch,
  after: (siteId: string) => void = () => {},
): Promise<string> {
  let id = ""
  const commit = () =>
    ctx.db.tx(() => {
      const live = getWorkspace(ctx, w.id)
      if (!live) throw notFound("Workspace")
      id = insertSite(ctx, live, actor.id, checkSite(ctx, live, input), enabled)
      if (enabled) takeSlot(ctx, actor, id, swapSiteId)
      after(id)
    })
  if (enabled) await startOrPush(ctx, w, commit)
  else await webLock(ctx, w.id, commit)
  return id
}

export async function createSite(ctx: Ctx, actor: UserRow, workspaceId: string, input: WebSiteInput & Switch): Promise<string> {
  requireHosting(ctx)
  const w = administeredWorkspace(ctx, actor, workspaceId)
  checkSite(ctx, w, input)
  return addSite(ctx, w, actor, input, input)
}

function administeredSite(ctx: Ctx, actor: UserRow, siteId: string): { site: WebSiteRow; w: WorkspaceRow } {
  const site = getSite(ctx, siteId)
  if (!site) throw notFound("App")
  return { site, w: administeredWorkspace(ctx, actor, site.workspace_id) }
}

function oversightOf(ctx: Ctx, actor: UserRow, siteId: string): { site: WebSiteRow; byWorkspaceAdmin: boolean } {
  const site = getSite(ctx, siteId)
  if (!site) throw notFound("App")
  const w = sandboxWorkspace(ctx, actor, site.workspace_id)
  return { site, byWorkspaceAdmin: isWorkspaceAdmin(ctx, actor.id, w) }
}

function memberSite(ctx: Ctx, actor: UserRow, siteId: string): { site: WebSiteRow; w: WorkspaceRow } {
  const site = getSite(ctx, siteId)
  if (!site) throw notFound("App")
  return { site, w: accessibleWorkspace(ctx, actor, site.workspace_id) }
}

export async function updateSite(ctx: Ctx, actor: UserRow, siteId: string, input: WebSiteInput & Switch): Promise<void> {
  const { site, w } = administeredSite(ctx, actor, siteId)
  await changeSite(ctx, actor, w, site, input)
}

export async function changeSite(
  ctx: Ctx,
  actor: UserRow,
  w: WorkspaceRow,
  site: WebSiteRow,
  input: WebSiteInput & Switch,
  approved?: ApprovedChange<Settings<WebSiteSpec>>,
): Promise<void> {
  if (input.enabled) requireHosting(ctx)
  checkSite(ctx, w, input, site)
  const commit = () =>
    ctx.db.tx(() => {
      const live = getSite(ctx, site.id)
      const lw = getWorkspace(ctx, w.id)
      if (!live || !lw) throw notFound("App")
      const fields = checkSite(ctx, lw, input, live)
      const write = () => {
        if (input.enabled && !live.enabled) takeSlot(ctx, actor, site.id, input.swapSiteId)
        if (live.visibility === "private" && fields.visibility === "public") wantPurge(ctx, lw.id, site.id)
        ctx.db.run(
          `UPDATE workspace_web_sites SET sign_in_epoch = sign_in_epoch + (visibility = 'private' AND (? = 'public' OR ? != subdomain)), name = ?, subdomain = ?,
             command = ?, port = ?, cwd = ?, visibility = ?, credential_ids = ?, cache_mode = ?, enabled = ?, last_error = ?, updated = ?, revision = revision + 1 WHERE id = ?`,
          fields.visibility,
          fields.subdomain,
          fields.name,
          fields.subdomain,
          fields.command,
          fields.port,
          fields.cwd,
          fields.visibility,
          fields.credential_ids,
          fields.cache_mode,
          input.enabled ? 1 : 0,
          input.enabled || fields.credential_ids !== live.credential_ids ? null : live.last_error,
          nowIso(),
          site.id,
        )
        siteChanged(ctx, live)
      }
      const settings = { before: siteSettings(live), after: siteSettings({ ...fields, enabled: input.enabled ? 1 : 0 }) }
      applyChange(ctx, { what: "site", id: site.id, revision: live.revision }, settings, write, approved)
    })
  if (input.enabled && !site.enabled) await startOrPush(ctx, w, commit)
  else await webLock(ctx, w.id, commit)
}

function turnOff(ctx: Ctx, site: WebSiteRow, error: string | null = null): void {
  if (!site.enabled) return
  ctx.db.tx(() => {
    ctx.db.run("UPDATE workspace_web_sites SET enabled = 0, revision = revision + 1, last_error = ?, updated = ? WHERE id = ?", error, nowIso(), site.id)
    siteChanged(ctx, site)
    cancelChangeRequests(ctx, "site", site.id)
  })
}

function turnOffAsAdmin(ctx: Ctx, actor: UserRow, siteId: string): void {
  const { site, byWorkspaceAdmin } = oversightOf(ctx, actor, siteId)
  if (byWorkspaceAdmin) return turnOff(ctx, site)
  if (!site.enabled) return
  ctx.db.tx(() => {
    turnOff(ctx, site, "turned_off_by_system_admin")
    emit(ctx, "web_vm_stopped", { workspaceId: site.workspace_id, title: `${site.name}: ${webErrorText("turned_off_by_system_admin")}` })
  })
}

export async function setSiteEnabled(ctx: Ctx, actor: UserRow, siteId: string, enabled: boolean, swapSiteId?: string): Promise<void> {
  if (!enabled) return turnOffAsAdmin(ctx, actor, siteId)
  const { site, w } = administeredSite(ctx, actor, siteId)
  requireHosting(ctx)
  checkCredentials(ctx, w, json(site.credential_ids))
  await startOrPush(ctx, w, () =>
    ctx.db.tx(() => {
      const live = getSite(ctx, siteId)
      const lw = getWorkspace(ctx, w.id)
      if (!live || !lw) throw notFound("App")
      checkCredentials(ctx, lw, json(live.credential_ids))
      if (!live.enabled) takeSlot(ctx, actor, siteId, swapSiteId)
      ctx.db.run("UPDATE workspace_web_sites SET enabled = 1, last_error = NULL, revision = revision + 1 - enabled, updated = ? WHERE id = ?", nowIso(), siteId)
      siteChanged(ctx, live)
      if (!live.enabled) cancelChangeRequests(ctx, "site", siteId)
    }),
  )
}

export function deleteSite(ctx: Ctx, actor: UserRow, siteId: string): void {
  const { site } = administeredSite(ctx, actor, siteId)
  ctx.db.tx(() => {
    ctx.db.run("DELETE FROM workspace_web_sites WHERE id = ?", site.id)
    cancelChangeRequests(ctx, "site", site.id, "deleted")
    for (const { id, payload } of pendingSiteChecks(ctx)) if (payload.schedule!.checkWebSiteId === site.id) voidApproval(ctx, id, "site_deleted")
  })
  closeWebStreams(ctx, (stream) => stream.siteId === site.id)
  forgetLogs(ctx, (id) => id === site.id)
}

export async function restartSite(ctx: Ctx, actor: UserRow, siteId: string): Promise<SiteProcess["state"]> {
  const { site } = memberSite(ctx, actor, siteId)
  if (!site.enabled) throw conflict("This app is turned off. A Workspace Admin can turn it on.")
  const { state } = await restartSiteProcess(ctx, site.workspace_id, site.id)
  return state === "exited" ? "restarting" : state
}

export async function purgeSiteCache(ctx: Ctx, actor: UserRow, siteId: string, prefixes: string[] | undefined): Promise<void> {
  const { site } = administeredSite(ctx, actor, siteId)
  if (!ctx.config.relay.enabled) throw conflict("This server isn't using a Relay, so there are no cached copies of this app to clear.")
  if (!site.enabled || site.visibility !== "public") {
    throw conflict("The Relay keeps cached copies only of apps that are turned on and open to anyone, so there is nothing to clear for this one.")
  }
  await ctx.runtime.relay!.purgeCache(site.id, prefixes)
}

function serverNames({ config: { console, web, relay } }: Ctx) {
  return { console: new URL(console.base_url).hostname, web: web.base_domain, relay: relay.endpoint && splitHostPort(relay.endpoint, 443)!.host }
}

function allowedDomain(ctx: Ctx, siteId: string, typed: string, wwwRedirect: boolean): string {
  const problem = customDomainProblem(typed, wwwRedirect, serverNames(ctx))
  if (problem) throw invalid(problem)
  const domain = asciiDomain(typed)!
  const usedElsewhere = (name: string) => {
    const other = domainNamed(ctx, name)
    return other?.site_id === siteId ? undefined : other
  }
  if (usedElsewhere(domain)) throw conflict(`Another app on this server already uses ${domain}. Remove it there first, or use another domain.`)
  if (wwwRedirect && usedElsewhere(wwwAlias(domain))) {
    throw conflict(
      `Another app on this server already uses ${wwwAlias(domain)}, so it can't redirect here. Turn the redirect from www off, or remove that custom domain first.`,
    )
  }
  if (domain.startsWith("www.") && usedElsewhere(domain.slice(4))?.www_redirect) {
    throw conflict(`${domain} already redirects to another app on this server. Turn that redirect off first, or use another domain.`)
  }
  return domain
}

function openToAnyone(site: WebSiteRow): void {
  if (site.visibility !== "public") throw conflict("Only apps that are open to anyone can have a custom domain. Change who can open this app first.")
}

function requireCustomDomains(ctx: Ctx, siteId: string): void {
  requireHosting(ctx)
  const problem = whyUnavailable(ctx, siteId)
  if (problem) throw conflict(problem)
}

export function setSiteDomain(ctx: Ctx, actor: UserRow, siteId: string, input: { domain: string; wwwRedirect: boolean }): void {
  const { site } = administeredSite(ctx, actor, siteId)
  openToAnyone(site)
  requireCustomDomains(ctx, site.id)
  const domain = allowedDomain(ctx, site.id, input.domain, input.wwwRedirect)
  const www_redirect = input.wwwRedirect ? 1 : 0
  const before = domainOf(ctx, site.id)
  if (before?.domain === domain && before.www_redirect === www_redirect) return
  const fresh = newDomain({ site_id: site.id, domain, www_redirect }, site.enabled ? "pending_dns" : "paused_disabled")
  const { www_status, www_error, observed_www } = fresh
  if (before?.domain !== domain) return saveDomain(ctx, fresh)
  saveDomain(ctx, { ...before, www_redirect, www_status: isOn(before.status) ? www_status : "disabled", www_error, observed_www })
}

export function recordsFor(ctx: Ctx, actor: UserRow, siteId: string, typed: string, wwwRedirect: boolean): { domain: string; dns: DomainRecords } {
  const { site } = administeredSite(ctx, actor, siteId)
  openToAnyone(site)
  const domain = allowedDomain(ctx, site.id, typed, wwwRedirect)
  const enrollment = activeEnrollment(ctx)
  if (!enrollment) throw conflict("Custom domains need a Relay, and this server doesn't use one.")
  return { domain, dns: domainRecords(ctx, domain, enrollment.public_key) }
}

function siteWithDomain(ctx: Ctx, actor: UserRow, siteId: string) {
  const { site } = administeredSite(ctx, actor, siteId)
  return { site, domain: requireDomain(ctx, site) }
}

function requireDomain(ctx: Ctx, site: WebSiteRow) {
  const domain = domainOf(ctx, site.id)
  if (!domain) throw conflict("This app has no custom domain. Add one first.")
  return domain
}

export function removeSiteDomain(ctx: Ctx, actor: UserRow, siteId: string): void {
  const { site } = administeredSite(ctx, actor, siteId)
  ctx.db.tx(() => ctx.db.run("DELETE FROM relay_domains WHERE site_id = ?", site.id))
}

export function pauseSiteDomain(ctx: Ctx, actor: UserRow, siteId: string): void {
  const { site, byWorkspaceAdmin } = oversightOf(ctx, actor, siteId)
  const domain = requireDomain(ctx, site)
  ctx.db.tx(() => {
    domainEvent(ctx, domain, { event: "paused" })
    if (byWorkspaceAdmin || domainOf(ctx, site.id)!.status === domain.status) return
    const title = `${site.name} (${unicodeName(domain.domain)}): A System Admin paused this custom domain. A Workspace Admin can activate it again.`
    emit(ctx, "web_address_problem", { workspaceId: site.workspace_id, title })
  })
}

export function resumeSiteDomain(ctx: Ctx, actor: UserRow, siteId: string): void {
  const { site, domain } = siteWithDomain(ctx, actor, siteId)
  openToAnyone(site)
  if (!site.enabled) {
    const next = domain.status === "paused_disabled" ? "Turn it on first; its custom domain comes back with it." : "Turn it on first, then its custom domain."
    throw conflict(`This app is turned off. ${next}`)
  }
  requireCustomDomains(ctx, site.id)
  allowedDomain(ctx, site.id, domain.domain, false)
  domainEvent(ctx, domain, { event: "resumed" })
}

function siteWithActiveDomain(ctx: Ctx, actor: UserRow, siteId: string, next: string) {
  const { site, domain } = siteWithDomain(ctx, actor, siteId)
  if (!isOn(domain.status)) throw conflict(`This app's custom domain is paused. Activate it first, then ${next}.`)
  requireCustomDomains(ctx, site.id)
  return { site, domain }
}

export async function checkSiteDomain(ctx: Ctx, actor: UserRow, siteId: string): Promise<void> {
  const { site, domain } = siteWithActiveDomain(ctx, actor, siteId, "check it")
  await ctx.runtime.relay!.checkDomain(site.id, domain.domain)
}

function wantedRecords(ctx: Ctx, actor: UserRow, siteId: string): Wanted {
  const { site, domain: row } = siteWithActiveDomain(ctx, actor, siteId, "set up its DNS")
  if (!ctx.runtime.relay?.current) throw notConnected()
  const domain = allowedDomain(ctx, site.id, row.domain, false)
  return {
    domain,
    www: !!row.www_redirect && !customDomainProblem(domain, true, serverNames(ctx)),
    dns: domainRecords(ctx, domain, activeEnrollment(ctx)!.public_key),
    isAppsDomain: domain === ctx.config.web.base_domain,
  }
}

export async function previewCloudflare(ctx: Ctx, actor: UserRow, siteId: string, typed: string): Promise<CloudflarePlan> {
  const wanted = wantedRecords(ctx, actor, siteId)
  return (await readPlan(ctx, checkedToken(typed), wanted)).plan
}

export async function applyCloudflare(ctx: Ctx, actor: UserRow, siteId: string, input: { token: string; planHash: string }): Promise<CloudflareApplied> {
  const wanted = wantedRecords(ctx, actor, siteId)
  const token = checkedToken(input.token)
  const latest = await readPlan(ctx, token, wanted)
  if (!isDeepStrictEqual(wantedRecords(ctx, actor, siteId), wanted)) {
    throw conflict("The custom domain or the Relay's addresses changed in the meantime. Go back and review the changes again.")
  }
  const { plan } = latest
  if (plan.hash !== input.planHash) {
    throw new ApiError(409, "cloudflare_plan_changed", "The DNS records changed after you reviewed them. Review the updated list, then try again.", { plan })
  }
  if (plan.remove.length + plan.create.length) await writePlan(ctx, token, latest)
  const checkProblem = await checkSiteDomain(ctx, actor, siteId).then(
    () => null,
    (error: unknown) => (error instanceof ApiError ? error.message : "The DNS check didn't finish. Try it again in a moment."),
  )
  return { plan, checkProblem }
}

export function siteLogs(ctx: Ctx, actor: UserRow, siteId: string, after: number) {
  const { site } = memberSite(ctx, actor, siteId)
  return readLog(ctx, site.id, after)
}

function startableWorkspace(ctx: Ctx, actor: UserRow | "operator", workspaceId: string): WorkspaceRow {
  requireHosting(ctx)
  const w = sandboxWorkspace(ctx, actor, workspaceId)
  if (!enabledSites(ctx, w.id).length) throw conflict("This workspace has no app turned on. Turn one on first.")
  return w
}

export async function startWebSandbox(ctx: Ctx, actor: UserRow | "operator", workspaceId: string): Promise<void> {
  await startOrPush(ctx, startableWorkspace(ctx, actor, workspaceId), () => {})
}

export async function stopWebSandbox(ctx: Ctx, actor: UserRow | "operator", workspaceId: string): Promise<void> {
  const w = sandboxWorkspace(ctx, actor, workspaceId)
  const byAdmin = actor !== "operator" && isWorkspaceAdmin(ctx, actor.id, w)
  await webLock(ctx, w.id, () =>
    stopWebVm(ctx, w.id, byAdmin ? "stopped_manually" : "stopped_by_system_admin", { graceful: true, notify: byAdmin ? undefined : "web_vm_stopped" }),
  )
}

export async function rebootWebSandbox(ctx: Ctx, actor: UserRow | "operator", workspaceId: string): Promise<void> {
  const w = startableWorkspace(ctx, actor, workspaceId)
  await webLock(ctx, w.id, () => stopWebVm(ctx, w.id, null, { graceful: true }))
  await startOrPush(ctx, w, () => {})
}

const pendingSiteChecks = (ctx: Ctx) =>
  ctx.db
    .all<{ id: string; payload: string }>(
      "SELECT id, payload FROM approvals WHERE status = 'pending' AND kind IN ('schedule_register', 'schedule_update') AND payload ->> '$.schedule.checkKind' = 'web_site'",
    )
    .map(({ id, payload }) => ({ id, payload: json<ApprovalPayload>(payload) }))

export function voidWebApprovals(ctx: Ctx): void {
  if (ctx.config.web.base_domain) return
  const apps = ctx.db.all<{ id: string }>("SELECT id FROM approvals WHERE status = 'pending' AND kind IN ('web_site_register', 'web_site_update')")
  const checks = pendingSiteChecks(ctx).filter(({ payload: { schedule } }) => !onlySwitchesOff(schedule!.target?.before, schedule!))
  for (const { id } of [...apps, ...checks]) voidApproval(ctx, id, "hosting_off")
}

export function webHosting(ctx: Ctx, visibleWorkspaces: ReadonlySet<string>): WebHosting {
  const { web, vm } = ctx.config
  return {
    baseDomain: web.base_domain,
    maxSitesPerWorkspace: web.max_sites_per_workspace,
    maxSandboxes: vm.max_web,
    cpus: vm.web_cpus,
    memMb: vm.web_mem_mb,
    relay: visibleWorkspaces.size ? hostingRelay(ctx, visibleWorkspaces) : null,
  }
}

export const siteSettings = (row: SiteFields & Pick<WebSiteRow, "enabled">): Settings<WebSiteSpec> & { cacheMode: CacheMode } => ({
  name: row.name,
  subdomain: row.subdomain,
  command: row.command,
  port: row.port,
  cwd: row.cwd,
  visibility: row.visibility,
  credentialIds: json(row.credential_ids),
  cacheMode: row.cache_mode,
  enabled: !!row.enabled,
})

export function siteView(ctx: Ctx, row: WebSiteRow): WebSite {
  const relay = siteRelay(ctx, row)
  const domain = ctx.config.relay.enabled && relay?.customDomain?.status === "active" ? relay.customDomain : null
  const state = webVmOf(ctx, row.workspace_id)
  const process = row.enabled && state?.status === "running" ? (state.sites.get(row.id) ?? null) : null
  return {
    ...siteSettings(row),
    id: row.id,
    workspaceId: row.workspace_id,
    createdBy: row.created_by_user_id,
    lastError: row.last_error,
    url: siteUrl(ctx, row),
    customAddress: domain && { domain: domain.domain, unicodeDomain: domain.unicodeDomain },
    process: process && { state: process.state === "exited" ? "restarting" : process.state, exitCode: process.exitCode, signal: process.signal },
    relay,
    created: row.created,
    updated: row.updated,
  }
}

export function siteViews(ctx: Ctx, workspaceIds: string[], administered: ReadonlySet<string>): WebSite[] {
  if (!workspaceIds.length) return []
  const rows = ctx.db.all<WebSiteRow>(
    `SELECT * FROM workspace_web_sites WHERE workspace_id IN (${workspaceIds.map(() => "?").join(", ")}) ORDER BY created, id`,
    ...workspaceIds,
  )
  return rows.map((row) => {
    const view = siteView(ctx, row)
    if (administered.has(row.workspace_id) || !view.relay) return view
    return { ...view, relay: { rejected: view.relay.rejected, edge: null, certificate: null, customDomain: null } }
  })
}

export function webLogsArePrivate(ctx: Ctx, site: WebSiteRow): boolean {
  if (ctx.runtime.siteLogs.get(site.id)?.privateEnv || webVmOf(ctx, site.workspace_id)?.privateEnv) return true
  const attached = [site, ...ctx.db.all<WebSiteRow>("SELECT * FROM workspace_web_sites WHERE workspace_id = ? AND enabled = 1", site.workspace_id)]
  return attached.some((row) => json<string[]>(row.credential_ids).some((id) => getLabeled(ctx, "credential", id)?.confidentiality === "PRIVATE"))
}

export function webRestartNeedsCheck(ctx: Ctx, workspaceId: string, input: unknown): boolean {
  const ref = (input as { site?: unknown } | null)?.site
  const site = typeof ref === "string" ? findSite(ctx, workspaceId, ref) : undefined
  return !!webVmOf(ctx, workspaceId)?.envCredentials || site?.visibility === "public"
}
