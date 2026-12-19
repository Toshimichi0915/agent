import type { Ctx } from "../context.ts"
import { ApiError, conflict } from "../errors.ts"
import type { RelayConnection, RequestError } from "./connection.ts"
import { reportOnDomain } from "./domains.ts"
import type { SyncRoutesAck } from "./messages.ts"
import { notConnected, TokenBucket } from "./purges.ts"
import type { Routes } from "./routes.ts"

const APART_MS = 5_000

const tryAgain = () => new ApiError(429, "rate_limited", "This server just asked the relay to check custom domains. Try again in a few seconds.")
const notYet = () => new ApiError(503, "relay_unavailable", "The relay hasn't confirmed the latest changes to this server's apps yet. Try again in a moment.")

const notServed = () => conflict("The relay doesn't serve this app at the moment, so it can't check its custom domain. The app's page says why.")

function problemFor({ code }: RequestError): ApiError {
  if (code === "rate_limited") return tryAgain()
  if (code === "unknown_site") return notServed()
  return new ApiError(502, "check_failed", "The relay didn't finish checking the domain. Try again in a moment.")
}

export class DomainChecks {
  readonly #ctx: Ctx
  readonly #current: () => RelayConnection | null
  readonly #bucket = new TokenBucket()
  readonly #next = new Map<string, number>()
  #accepted: { connection: RelayConnection; domains: Map<string, string | undefined> } | null = null

  constructor(ctx: Ctx, current: () => RelayConnection | null) {
    this.#ctx = ctx
    this.#current = current
  }

  routesAccepted(connection: RelayConnection, { web_sites }: Routes, { accepted }: SyncRoutesAck): void {
    const served = web_sites.filter(({ site_id }) => accepted.includes(site_id))
    this.#accepted = { connection, domains: new Map(served.map(({ site_id, custom_domain }) => [site_id, custom_domain])) }
  }

  async check(siteId: string, domain: string): Promise<void> {
    const connection = this.#current()
    if (!connection || connection.closing) throw notConnected()
    const upToDate = () => connection === this.#current() && !connection.routesUnanswered
    if (!upToDate() || connection !== this.#accepted?.connection) throw notYet()
    if (this.#accepted.domains.get(siteId) !== domain) throw notServed()
    const now = performance.now()
    if ((this.#next.get(siteId) ?? 0) > now || this.#bucket.take(connection.limits.custom_domain_verifies_per_min) > 0) throw tryAgain()
    this.#next.set(siteId, now + APART_MS)
    const report = await connection.request("CUSTOM_DOMAIN_VERIFY", { site_id: siteId, custom_domain: domain }).catch((error: RequestError) => {
      throw problemFor(error)
    })
    reportOnDomain(this.#ctx, siteId, domain, upToDate() ? "reported" : "observed", report)
  }
}
