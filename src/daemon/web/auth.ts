import { hkdfSync } from "node:crypto"

import { siteOrigin } from "../../shared/web.ts"
import type { Ctx } from "../context.ts"
import { getWorkspace, isMember } from "../core/acl.ts"
import { authenticateHash } from "../core/auth.ts"
import { open, randomToken, seal, sha256hex } from "../crypto.ts"
import type { UserRow, WebSiteRow } from "../db/rows.ts"
import type { WebTicket } from "./sandbox.ts"

const TICKET_TTL_MS = 30_000
const MAX_TICKETS = 4096

const secureConsole = (ctx: Ctx) => new URL(ctx.config.console.base_url).protocol === "https:"
export const siteCookieName = (ctx: Ctx) => (secureConsole(ctx) ? "__Host-hortus-web" : "hortus-web")
export const siteCookie = (ctx: Ctx, value: string | null) =>
  `${siteCookieName(ctx)}=${value ?? ""}; HttpOnly; SameSite=Lax; Path=/${value === null ? "; Max-Age=0" : ""}${secureConsole(ctx) ? "; Secure" : ""}`
export const RESERVED_COOKIES = new Set(["__host-hortus-web", "hortus-web", "__host-hortus", "hortus"])

export const originOf = (ctx: Ctx, site: Pick<WebSiteRow, "subdomain">) => siteOrigin(ctx.config.console.base_url, ctx.config.web.base_domain!, site.subdomain)
export const siteUrl = (ctx: Ctx, site: Pick<WebSiteRow, "subdomain">) => (ctx.config.web.base_domain ? `${originOf(ctx, site)}/` : null)

const cookieKey = (ctx: Ctx) => Buffer.from(hkdfSync("sha256", ctx.key, Buffer.alloc(0), "hortus web app sign-in cookie", 32))

type SignIn = { session: string; site: string; epoch?: number }

export function sealSiteCookie(ctx: Ctx, sessionHash: string, { id, sign_in_epoch }: WebSiteRow): string {
  const signIn: SignIn = { session: sessionHash, site: id, epoch: sign_in_epoch }
  return seal(cookieKey(ctx), JSON.stringify(signIn)).toString("base64url")
}

export function openSiteCookie(ctx: Ctx, value: string, { id, sign_in_epoch }: WebSiteRow): string | null {
  try {
    const { session, site, epoch = 0 } = JSON.parse(open(cookieKey(ctx), Buffer.from(value, "base64url")).toString("utf8")) as SignIn
    return site === id && epoch === sign_in_epoch && typeof session === "string" ? session : null
  } catch {
    return null
  }
}

export function siteViewer(ctx: Ctx, sessionHash: string, site: WebSiteRow): UserRow | null {
  const signedIn = authenticateHash(ctx, sessionHash)
  const w = getWorkspace(ctx, site.workspace_id)
  if (!signedIn || !w || !site.enabled || site.visibility !== "private" || !ctx.config.web.base_domain) return null
  return isMember(ctx, signedIn.user.id, w) ? signedIn.user : null
}

export function mintTicket(ctx: Ctx, ticket: Omit<WebTicket, "expires">): string {
  const tickets = ctx.runtime.webTickets
  const now = Date.now()
  for (const [key, held] of tickets) if (held.expires <= now) tickets.delete(key)
  while (tickets.size >= MAX_TICKETS) tickets.delete(tickets.keys().next().value!)
  const value = randomToken()
  tickets.set(sha256hex(value), { ...ticket, expires: now + TICKET_TTL_MS })
  return value
}

export function consumeTicket(ctx: Ctx, value: string): WebTicket | null {
  const key = sha256hex(value)
  const ticket = ctx.runtime.webTickets.get(key)
  ctx.runtime.webTickets.delete(key)
  return ticket && ticket.expires > Date.now() ? ticket : null
}
