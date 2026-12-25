import { commandProblem, cwdProblem, portProblem, siteNameProblem, subdomainProblem } from "@shared/web"
import { envClashes } from "@/components/sessions"
import { envCredentials } from "./perms"
import type { ID, Snapshot, WebSandbox, WebSite, WebSiteSpec, Workspace } from "./types"

export type SiteState = "off" | "hosting_off" | "stopped" | "starting" | "running" | "restarting" | "crash_loop"

export const SITE_STATE_LABEL: Record<SiteState, string> = {
  off: "Off",
  hosting_off: "Web hosting off",
  stopped: "Stopped",
  starting: "Starting",
  running: "Running",
  restarting: "Restarting",
  crash_loop: "Keeps crashing",
}

export function isLikelyApex(domain: string): boolean {
  const parts = domain.split(".")
  return parts.length === 2 || (parts.length === 3 && /^(co|com|org|net|gov|edu|ac|ne|or)\.[a-z]{2}$/.test(parts.slice(-2).join(".")))
}

export function likelyZone(domain: string): string {
  let name = domain
  while (!isLikelyApex(name) && name.includes(".")) name = name.slice(name.indexOf(".") + 1)
  return name
}

export const hostingOn = (db: Snapshot) => !!db.webHosting.baseDomain
export const sitesOf = (db: Snapshot, workspaceId: ID) => db.webSites.filter((s) => s.workspaceId === workspaceId)
export const credentialSites = (db: Snapshot, workspaceId: ID, credentialId: ID) =>
  sitesOf(db, workspaceId).filter((s) => s.enabled && s.credentialIds.includes(credentialId))
export const webSandboxOf = (db: Snapshot, workspaceId: ID): WebSandbox | undefined => db.webSandboxes.find((b) => b.workspaceId === workspaceId)
export const showWebApps = (db: Snapshot, w: Workspace) => hostingOn(db) || sitesOf(db, w.id).length > 0

export function siteState(db: Snapshot, site: WebSite): SiteState {
  if (!site.enabled) return "off"
  if (!hostingOn(db)) return "hosting_off"
  const box = webSandboxOf(db, site.workspaceId)
  if (!box || box.status === "stopped") return "stopped"
  if (box.status === "starting") return "starting"
  return site.process?.state ?? "starting"
}

export const canRestartSite = (state: SiteState) => state === "starting" || state === "running" || state === "restarting" || state === "crash_loop"

export const emptySpec = (port = 3000): WebSiteSpec => ({ name: "", subdomain: "", command: "", port, cwd: ".", visibility: "private", credentialIds: [] })

export const specOf = ({ name, subdomain, command, port, cwd, visibility, credentialIds, cacheMode }: WebSiteSpec): WebSiteSpec => ({
  name,
  subdomain,
  command,
  port,
  cwd,
  visibility,
  credentialIds: [...credentialIds],
  cacheMode,
})

export function freePort(db: Snapshot, workspaceId: ID): number {
  const used = new Set(sitesOf(db, workspaceId).map((s) => s.port))
  let port = 3000
  while (used.has(port)) port++
  return port
}

export type SpecProblems = Partial<Record<"name" | "command" | "cwd" | "port" | "subdomain" | "credentials", string>>

export const SITE_FIELD_LABELS: Record<keyof SpecProblems, string> = {
  name: "Name",
  command: "Start command",
  cwd: "Folder",
  port: "Port",
  subdomain: "Address",
  credentials: "Credentials",
}

export function specProblems(db: Snapshot, w: Workspace, spec: WebSiteSpec, siteId?: ID): SpecProblems {
  const others = sitesOf(db, w.id).filter((s) => s.id !== siteId)
  const name = spec.name.trim()
  const subdomain = spec.subdomain.trim().toLowerCase()
  const usable = envCredentials(db, w)
  const portOwner = others.find((s) => s.port === spec.port)
  const problems: SpecProblems = {
    name: siteNameProblem(name) ?? (others.some((s) => s.name === name) ? `This workspace already has an app named ${name}.` : undefined),
    command: commandProblem(spec.command) ?? undefined,
    cwd: cwdProblem(spec.cwd) ?? undefined,
    port: portProblem(spec.port) ?? (portOwner ? `${portOwner.name} already uses this port.` : undefined),
    subdomain:
      subdomainProblem(subdomain) ??
      (subdomain && db.webSites.some((s) => s.id !== siteId && s.subdomain === subdomain) ? "Another app already uses this address." : undefined),
    credentials: spec.credentialIds.some((id) => !usable.some((c) => c.id === id))
      ? "A credential is no longer available in this workspace. Untick it."
      : envClashes(usable.filter((c) => spec.credentialIds.includes(c.id))).length
        ? "Two credentials set the same variable. Untick one of them."
        : undefined,
  }
  return Object.fromEntries(Object.entries(problems).filter(([, v]) => v)) as SpecProblems
}

export const hasProblems = (problems: SpecProblems) => Object.keys(problems).length > 0

export const shortUrl = (url: string) => url.replace(/^https?:\/\//, "").replace(/\/$/, "")
