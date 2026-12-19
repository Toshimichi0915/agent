import type { Ctx } from "../context.ts"
import { emit } from "../core/notify.ts"
import { nowIso } from "../crypto.ts"
import type { RelaySiteRow, WebSiteRow } from "../db/rows.ts"
import { ApiError, conflict } from "../errors.ts"
import type { RelayConnection, RequestError } from "./connection.ts"
import type { Requests, SyncRoutesAck } from "./messages.ts"
import type { Routes } from "./routes.ts"
import { activeEnrollment } from "./store.ts"

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const FIRST_STEP_MS = 5_000
const LAST_STEP_MS = 15 * MINUTE_MS
const PATIENCE_MS = 10_000
const NOT_CLEARED =
  "The relay hasn't confirmed that it cleared its cached copies. Choose “Clear cached copies” in the app's menu. If that fails too, ask a System Admin."

type Purge = Requests["CACHE_PURGE"]
type Wanted = RelaySiteRow & Pick<WebSiteRow, "workspace_id" | "name" | "visibility" | "enabled"> & { purge_wanted_since: string }
type Asked = { purge: Purge; sent: boolean; settle(error: ApiError | null): void }

export const notConnected = () => new ApiError(503, "relay_unavailable", "hortus isn't connected to the relay right now. Try again in a moment.")
const tryAgain = () => new ApiError(429, "rate_limited", "The relay is still busy with earlier requests to clear cached copies. Try again in a moment.")
const unconfirmed = () => new ApiError(502, "purge_failed", "The relay didn't confirm that it cleared its cached copies. Try again in a moment.")

function problemFor({ code }: RequestError): ApiError {
  if (code === "rate_limited") return tryAgain()
  if (code === "unknown_site") return conflict("The relay doesn't serve this app to the public at the moment, so it keeps no cached copies of it.")
  if (code === "invalid_request") return new ApiError(502, "purge_failed", "The relay refused to clear its cached copies. Update hortus, then try again.")
  return unconfirmed()
}

export class TokenBucket {
  #tokens = Infinity
  #at = 0

  take(perMinute: number): number {
    const now = performance.now()
    this.#tokens = Math.min(Math.max(1, Math.floor(perMinute / 3)), this.#tokens + ((now - this.#at) * perMinute) / MINUTE_MS)
    this.#at = now
    if (this.#tokens < 1) return Math.ceil(((1 - this.#tokens) * MINUTE_MS) / perMinute)
    this.#tokens--
    return 0
  }
}

export class CachePurges {
  readonly #ctx: Ctx
  readonly #current: () => RelayConnection | null
  readonly #bucket = new TokenBucket()
  readonly #asked = new Map<string, Asked>()
  readonly #unanswered = new Set<string>()
  readonly #retries = new Map<string, { at: number; step: number }>()
  readonly #turns = new Map<string, number>()
  #turn = 0
  #accepted: RelayConnection | null = null
  #served = new Set<string>()
  #since: number | null = null
  #timer: NodeJS.Timeout | undefined

  constructor(ctx: Ctx, current: () => RelayConnection | null) {
    this.#ctx = ctx
    this.#current = current
  }

  routesAccepted(connection: RelayConnection, { web_sites }: Routes, { accepted }: SyncRoutesAck): void {
    this.#accepted = connection
    const cached = web_sites.filter(({ site_id, visibility }) => visibility === "public" && accepted.includes(site_id))
    this.#served = new Set(cached.map(({ site_id }) => site_id))
    this.#forget(this.#wanted().filter(({ site_id }) => !this.#served.has(site_id)))
    this.update()
  }

  update(): void {
    clearTimeout(this.#timer)
    this.#since ??= Date.now()
    let next = MINUTE_MS
    try {
      next = Math.min(this.#tellOverdue(this.#since), this.#sendDue())
    } catch (error) {
      console.error("hortusd: the relay's cached copies could not be cleared, which is tried again in a minute", error)
    }
    if (next < Infinity) this.#timer = setTimeout(() => this.update(), next)
  }

  pause(): void {
    clearTimeout(this.#timer)
    this.#since = null
    this.#accepted = null
    for (const { settle } of [...this.#asked.values()]) settle(notConnected())
  }

  purge(siteId: string, prefixes: string[] | undefined): Promise<void> {
    const connection = this.#ready()
    if (!connection) throw notConnected()
    if (!connection.capabilities.has("l7_public_edge")) throw conflict("The relay keeps no cached copies of this server's apps, so there is nothing to clear.")
    if (this.#asked.has(siteId)) throw tryAgain()
    return new Promise((resolve, reject) => {
      const settle = (error: ApiError | null) => {
        clearTimeout(limit)
        if (this.#asked.get(siteId) === asked) this.#asked.delete(siteId)
        if (error) reject(error)
        else resolve()
      }
      const asked: Asked = { purge: { site_id: siteId, ...(prefixes ? { scope: "prefix", prefixes } : { scope: "site" }) }, sent: false, settle }
      const limit = setTimeout(() => asked.sent || settle(tryAgain()), PATIENCE_MS)
      this.#asked.set(siteId, asked)
      this.update()
    })
  }

  #ready(): RelayConnection | null {
    const connection = this.#current()
    return connection && connection === this.#accepted && !connection.closing ? connection : null
  }

  #wanted(): Wanted[] {
    return this.#ctx.db.all<Wanted>(
      `SELECT r.*, s.workspace_id, s.name, s.visibility, s.enabled FROM relay_sites r JOIN workspace_web_sites s ON s.id = r.site_id
       WHERE r.purge_wanted_since IS NOT NULL ORDER BY r.purge_wanted_since, r.site_id`,
    )
  }

  #sendDue(): number {
    const connection = this.#ready()
    if (!connection) return Infinity
    const wanted = this.#wanted()
    if (!connection.capabilities.has("l7_public_edge")) {
      this.#forget(wanted)
      return Infinity
    }
    const now = performance.now()
    let next = Infinity
    const due: { id: string; send(): Promise<void> }[] = []
    for (const [id, asked] of this.#asked) if (!asked.sent) due.push({ id, send: () => this.#sendAsked(asked, connection) })
    for (const site of wanted) {
      if (this.#unanswered.has(site.site_id) || !this.#served.has(site.site_id)) continue
      const { at } = this.#retries.get(site.site_id) ?? { at: 0 }
      if (at > now) next = Math.min(next, at - now)
      else due.push({ id: site.site_id, send: () => this.#sendWanted(site, connection) })
    }
    const lastTurn = ({ id }: { id: string }) => this.#turns.get(id) ?? 0
    for (const { id, send } of due.sort((a, b) => lastTurn(a) - lastTurn(b))) {
      const wait = this.#bucket.take(connection.limits.cache_purges_per_min)
      if (wait > 0) return Math.min(next, wait)
      this.#turns.set(id, ++this.#turn)
      send().catch((error) => console.error("hortusd: the relay's answer to a purge could not be handled", error))
    }
    return next
  }

  async #request(connection: RelayConnection, purge: Purge): Promise<RequestError | null> {
    return connection.request("CACHE_PURGE", purge).then(
      () => null,
      (error: RequestError) => error,
    )
  }

  async #sendAsked(asked: Asked, connection: RelayConnection): Promise<void> {
    asked.sent = true
    const error = await this.#request(connection, asked.purge)
    asked.settle(error && problemFor(error))
  }

  async #sendWanted(site: Wanted, connection: RelayConnection): Promise<void> {
    const id = site.site_id
    this.#unanswered.add(id)
    const error = await this.#request(connection, { site_id: id, scope: "site" })
    this.#unanswered.delete(id)
    if (!error || error.code === "unknown_site" || error.code === "invalid_request") this.#finish(site, error?.code === "invalid_request")
    else if (error.kind !== "closed") {
      const step = this.#retries.get(id)?.step ?? FIRST_STEP_MS
      this.#retries.set(id, { at: performance.now() + Math.random() * step, step: Math.min(step * 2, LAST_STEP_MS) })
    }
    if (this.#since !== null) this.update()
  }

  #finish(site: Wanted, failed: boolean): void {
    this.#retries.delete(site.site_id)
    this.#ctx.db.tx(() => {
      if (failed) this.#tell(site)
      this.#ctx.db.run(
        "UPDATE relay_sites SET purge_wanted_since = CASE WHEN purge_count > ? THEN ? END, purge_alerted = 0 WHERE site_id = ?",
        site.purge_count,
        nowIso(),
        site.site_id,
      )
    })
  }

  #forget(sites: Wanted[]): void {
    if (!sites.length) return
    this.#ctx.db.tx(() => {
      for (const { site_id } of sites) this.#ctx.db.run("UPDATE relay_sites SET purge_wanted_since = NULL, purge_alerted = 0 WHERE site_id = ?", site_id)
    })
  }

  #tellOverdue(since: number): number {
    if (!activeEnrollment(this.#ctx)?.joined) return Infinity
    let next = Infinity
    for (const site of this.#wanted()) {
      if (site.purge_alerted || !site.enabled || site.visibility !== "public" || site.rejection) continue
      const left = Math.max(Date.parse(site.purge_wanted_since), since) + HOUR_MS - Date.now()
      if (left > 0) next = Math.min(next, left)
      else this.#ctx.db.tx(() => this.#tell(site))
    }
    return next
  }

  #tell({ site_id, workspace_id, name }: Wanted): void {
    const told = this.#ctx.db.run("UPDATE relay_sites SET purge_alerted = 1 WHERE site_id = ? AND purge_alerted = 0", site_id).changes > 0
    if (told) emit(this.#ctx, "web_site_purge_failed", { workspaceId: workspace_id, title: `${name}: ${NOT_CLEARED}` })
  }
}
