import { randomInt } from "node:crypto"

import type { WebSiteInput } from "../../shared/api.ts"
import type { SiteProcess, WebHosting, WebSite } from "../../shared/model.ts"
import { commandProblem, cwdProblem, generatedSubdomain, portProblem, siteNameProblem, subdomainProblem } from "../../shared/web.ts"
import { webErrorText } from "../../shared/wording.ts"
import type { Ctx } from "../context.ts"
import { accessibleWorkspace, administeredWorkspace, getLabeled, getUser, getWorkspace, isSysAdmin, isWorkspaceAdmin, usable } from "../core/acl.ts"
import { envCollision } from "../core/resources.ts"
import { voidApproval } from "../core/sessions.ts"
import { newId, nowIso } from "../crypto.ts"
import { json } from "../db/index.ts"
import type { CredentialRow, UserRow, WebSiteRow, WorkspaceRow } from "../db/rows.ts"
import { ApiError, conflict, invalid, notFound } from "../errors.ts"
import { siteUrl } from "./auth.ts"
import { closeWebStreams, enabledSites, forgetLogs, readLog, restartSiteProcess, startOrPush, stopWebVm, webLock, webVmOf } from "./sandbox.ts"

const ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789"
const shortId = () => Array.from({ length: 6 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("")

export type SiteFields = Omit<WebSiteRow, "id" | "workspace_id" | "created_by_user_id" | "enabled" | "last_error" | "created" | "updated">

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
  if (input.subdomain && taken(subdomain)) throw conflict(`The address ${subdomain} is already used by another app. Choose another.`)
  while (taken(subdomain)) subdomain = generatedSubdomain(name, shortId())
  const credentialIds = [...new Set(input.credentialIds)]
  checkCredentials(ctx, w, credentialIds)
  return { name, subdomain, command: input.command, port: input.port, cwd, visibility: input.visibility, credential_ids: JSON.stringify(credentialIds) }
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
    "INSERT INTO workspace_web_sites (id, workspace_id, created_by_user_id, name, subdomain, command, port, cwd, visibility, credential_ids, enabled, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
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
    enabled ? 1 : 0,
    now,
    now,
  )
  return id
}

export async function addSite(
  ctx: Ctx,
  w: WorkspaceRow,
  createdBy: string,
  input: WebSiteInput,
  enabled: boolean,
  after: (siteId: string) => void = () => {},
): Promise<string> {
  let id = ""
  const commit = () =>
    ctx.db.tx(() => {
      const live = getWorkspace(ctx, w.id)
      if (!live) throw notFound("Workspace")
      id = insertSite(ctx, live, createdBy, checkSite(ctx, live, input), enabled)
      after(id)
    })
  if (enabled) await startOrPush(ctx, w, commit)
  else await webLock(ctx, w.id, commit)
  return id
}

export async function createSite(ctx: Ctx, actor: UserRow, workspaceId: string, input: WebSiteInput & { enabled: boolean }): Promise<string> {
  requireHosting(ctx)
  const w = administeredWorkspace(ctx, actor, workspaceId)
  checkSite(ctx, w, input)
  return addSite(ctx, w, actor.id, input, input.enabled)
}

function administeredSite(ctx: Ctx, actor: UserRow, siteId: string): { site: WebSiteRow; w: WorkspaceRow } {
  const site = getSite(ctx, siteId)
  if (!site) throw notFound("App")
  return { site, w: administeredWorkspace(ctx, actor, site.workspace_id) }
}

function memberSite(ctx: Ctx, actor: UserRow, siteId: string): { site: WebSiteRow; w: WorkspaceRow } {
  const site = getSite(ctx, siteId)
  if (!site) throw notFound("App")
  return { site, w: accessibleWorkspace(ctx, actor, site.workspace_id) }
}

export async function updateSite(ctx: Ctx, actor: UserRow, siteId: string, input: WebSiteInput & { enabled: boolean }): Promise<void> {
  const { site, w } = administeredSite(ctx, actor, siteId)
  if (input.enabled) requireHosting(ctx)
  checkSite(ctx, w, input, site)
  const commit = () =>
    ctx.db.tx(() => {
      const live = getSite(ctx, siteId)
      const lw = getWorkspace(ctx, w.id)
      if (!live || !lw) throw notFound("App")
      const fields = checkSite(ctx, lw, input, live)
      ctx.db.run(
        "UPDATE workspace_web_sites SET name = ?, subdomain = ?, command = ?, port = ?, cwd = ?, visibility = ?, credential_ids = ?, enabled = ?, last_error = ?, updated = ? WHERE id = ?",
        fields.name,
        fields.subdomain,
        fields.command,
        fields.port,
        fields.cwd,
        fields.visibility,
        fields.credential_ids,
        input.enabled ? 1 : 0,
        input.enabled ? null : live.last_error,
        nowIso(),
        siteId,
      )
    })
  if (input.enabled && !site.enabled) await startOrPush(ctx, w, commit)
  else await webLock(ctx, w.id, commit)
}

export async function setSiteEnabled(ctx: Ctx, actor: UserRow, siteId: string, enabled: boolean): Promise<void> {
  const { site, w } = administeredSite(ctx, actor, siteId)
  if (!enabled) {
    ctx.db.tx(() => ctx.db.run("UPDATE workspace_web_sites SET enabled = 0, updated = ? WHERE id = ?", nowIso(), site.id))
    return
  }
  requireHosting(ctx)
  checkCredentials(ctx, w, json(site.credential_ids))
  await startOrPush(ctx, w, () =>
    ctx.db.tx(() => {
      const live = getSite(ctx, siteId)
      const lw = getWorkspace(ctx, w.id)
      if (!live || !lw) throw notFound("App")
      checkCredentials(ctx, lw, json(live.credential_ids))
      ctx.db.run("UPDATE workspace_web_sites SET enabled = 1, last_error = NULL, updated = ? WHERE id = ?", nowIso(), siteId)
    }),
  )
}

export function deleteSite(ctx: Ctx, actor: UserRow, siteId: string): void {
  const { site } = administeredSite(ctx, actor, siteId)
  ctx.db.tx(() => ctx.db.run("DELETE FROM workspace_web_sites WHERE id = ?", site.id))
  closeWebStreams(ctx, (stream) => stream.siteId === site.id)
  forgetLogs(ctx, (id) => id === site.id)
}

export async function restartSite(ctx: Ctx, actor: UserRow, siteId: string): Promise<SiteProcess["state"]> {
  const { site } = memberSite(ctx, actor, siteId)
  if (!site.enabled) throw conflict("This app is turned off. A Workspace Admin can turn it on.")
  const { state } = await restartSiteProcess(ctx, site.workspace_id, site.id)
  return state === "exited" ? "restarting" : state
}

export function siteLogs(ctx: Ctx, actor: UserRow, siteId: string, after: number) {
  const { site } = memberSite(ctx, actor, siteId)
  return readLog(ctx, site.id, after)
}

function sandboxWorkspace(ctx: Ctx, actor: UserRow | "operator", workspaceId: string): WorkspaceRow {
  const live = actor === "operator" ? null : getUser(ctx, actor.id)
  if (actor !== "operator" && !(live && isSysAdmin(live) && !live.disabled)) return administeredWorkspace(ctx, actor, workspaceId)
  const w = getWorkspace(ctx, workspaceId)
  if (!w) throw notFound("Workspace")
  return w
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

export function voidWebApprovals(ctx: Ctx): void {
  if (ctx.config.web.base_domain) return
  for (const { id } of ctx.db.all<{ id: string }>("SELECT id FROM approvals WHERE kind = 'web_site_register' AND status = 'pending'"))
    voidApproval(ctx, id, "hosting_off")
}

export function webHosting(ctx: Ctx): WebHosting {
  const { web, vm } = ctx.config
  return { baseDomain: web.base_domain, maxSitesPerWorkspace: web.max_sites_per_workspace, maxSandboxes: vm.max_web, cpus: vm.web_cpus, memMb: vm.web_mem_mb }
}

export function siteView(ctx: Ctx, row: WebSiteRow): WebSite {
  const state = webVmOf(ctx, row.workspace_id)
  const process = row.enabled && state?.status === "running" ? (state.sites.get(row.id) ?? null) : null
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    createdBy: row.created_by_user_id,
    name: row.name,
    subdomain: row.subdomain,
    command: row.command,
    port: row.port,
    cwd: row.cwd,
    visibility: row.visibility,
    credentialIds: json(row.credential_ids),
    enabled: !!row.enabled,
    lastError: row.last_error,
    url: siteUrl(ctx, row),
    process: process && { state: process.state === "exited" ? "restarting" : process.state, exitCode: process.exitCode, signal: process.signal },
    created: row.created,
    updated: row.updated,
  }
}

export function siteViews(ctx: Ctx, workspaceIds: string[]): WebSite[] {
  if (!workspaceIds.length) return []
  const rows = ctx.db.all<WebSiteRow>(
    `SELECT * FROM workspace_web_sites WHERE workspace_id IN (${workspaceIds.map(() => "?").join(", ")}) ORDER BY created, id`,
    ...workspaceIds,
  )
  return rows.map((row) => siteView(ctx, row))
}

export function logsArePrivate(ctx: Ctx, site: WebSiteRow): boolean {
  if (ctx.runtime.siteLogs.get(site.id)?.privateEnv || webVmOf(ctx, site.workspace_id)?.privateEnv) return true
  const attached = [site, ...ctx.db.all<WebSiteRow>("SELECT * FROM workspace_web_sites WHERE workspace_id = ? AND enabled = 1", site.workspace_id)]
  return attached.some((row) => json<string[]>(row.credential_ids).some((id) => getLabeled(ctx, "credential", id)?.confidentiality === "PRIVATE"))
}

export function restartNeedsCheck(ctx: Ctx, workspaceId: string, input: unknown): boolean {
  const ref = (input as { site?: unknown } | null)?.site
  const site = typeof ref === "string" ? findSite(ctx, workspaceId, ref) : undefined
  return !!webVmOf(ctx, workspaceId)?.envCredentials || site?.visibility === "public"
}

export function credentialNames(ctx: Ctx, w: WorkspaceRow, site: WebSiteRow): string[] {
  return json<string[]>(site.credential_ids).map((id) =>
    usable(ctx, w, "credential", id) ? (getLabeled(ctx, "credential", id)?.name ?? "[revoked]") : "[revoked]",
  )
}
