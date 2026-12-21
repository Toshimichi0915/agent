import { RELAY_SETTING_LABELS } from "../../shared/wording.ts"
import type { Ctx } from "../context.ts"
import { alertAdmins, clearAlerts } from "../core/alerts.ts"
import { nowIso } from "../crypto.ts"
import type { RelayAcmeOrderRow, RelayCertificateRow } from "../db/rows.ts"
import { ApiError, conflict } from "../errors.ts"
import { configuredAuthority, obtain, OrderError, register, validationContext, type Authority, type Certificate, type ChallengeType } from "./acme.ts"
import { latestOrder } from "./certificates.ts"
import { RequestError, type RelayConnection } from "./connection.ts"
import { DialError } from "./dial.ts"
import { Dns01Records } from "./dns01.ts"
import type { Capability, SyncRoutesAck } from "./messages.ts"
import { notConnected } from "./purges.ts"
import { buildRoutes, type Routes } from "./routes.ts"
import { acmeAccount, openKey, saveAcmeAccountUrl, sealKey } from "./store.ts"

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS
const MOST_AT_ONCE = 4
const MOST_A_MINUTE = 20
const ORDER_MS = 5 * MINUTE_MS
const FIRST_RETRY_MS = 5 * MINUTE_MS
const LAST_RETRY_MS = HOUR_MS
const LONGEST_HOLD_MS = 7 * DAY_MS
const HOLD_MS: Record<string, number> = { rateLimited: HOUR_MS, dns01_rate_limited: 15 * MINUTE_MS, dns01_limit_exceeded: 5 * MINUTE_MS }
const MOST_AN_HOUR_BY_HAND = 4
const EXPIRES_SOON_MS = 7 * DAY_MS
const RESUMABLE_MS = 7 * DAY_MS
const KEEP_EXPIRED_MS = 30 * DAY_MS
const CHECK_MS = HOUR_MS
const RECORDS_PAUSED = "The Relay's limit on DNS records was reached."

type Validity = Pick<RelayCertificateRow, "name" | "directory_url" | "not_before" | "not_after">
type Latest = Pick<RelayAcmeOrderRow, "name" | "retry_at" | "error">
type Kind = "wildcard" | "console" | "site"

const before = (ms: number) => new Date(Date.now() - ms).toISOString()
const after = (ms: number) => new Date(Date.now() + ms).toISOString()
const timeOf = (iso: string | null) => (iso ? Date.parse(iso) : 0)
const dateOf = (ms: number) => new Date(ms).toISOString().slice(0, 10)
const retryDelay = (failures: number) => Math.min(FIRST_RETRY_MS * 2 ** (failures - 1), LAST_RETRY_MS)

function inTime(ms: number): string {
  const minutes = Math.ceil(ms / MINUTE_MS)
  const [count, unit] = minutes < 120 ? [minutes, "minute"] : minutes < 48 * 60 ? [Math.ceil(minutes / 60), "hour"] : [Math.ceil(minutes / 1440), "day"]
  return `in ${count} ${unit}${count === 1 ? "" : "s"}`
}

function renewalOf({ not_before, not_after }: Validity): number {
  const end = Date.parse(not_after)
  return end - (end - Date.parse(not_before)) / 3
}

function codeOf(error: Error): string {
  if (error instanceof OrderError) return error.code
  if (error instanceof RequestError) return error.code ?? (error.kind === "timeout" ? "relay_timeout" : error.kind)
  return "failed"
}

export class CertificateOrders {
  readonly #ctx: Ctx
  readonly #current: () => RelayConnection | null
  readonly #records: Dns01Records
  #accepted: { connection: RelayConnection; names: Set<string> } | null = null
  #timer: NodeJS.Timeout | undefined

  constructor(ctx: Ctx, current: () => RelayConnection | null) {
    this.#ctx = ctx
    this.#current = current
    this.#records = new Dns01Records(ctx, current)
  }

  routesAccepted(connection: RelayConnection, { web_sites }: Routes, { console_accepted, accepted }: SyncRoutesAck): void {
    const sites = this.#passedThrough(
      web_sites.filter(({ site_id }) => accepted.includes(site_id)),
      connection.capabilities,
    )
    this.#accepted = { connection, names: new Set([...(console_accepted ? [this.#console] : []), ...sites]) }
    this.#records.routesAccepted(connection)
    this.update()
  }

  update(): void {
    clearTimeout(this.#timer)
    let next: number | null = FIRST_RETRY_MS
    try {
      next = this.#startDue()
    } catch (error) {
      console.error("hortusd: the certificates could not be checked, which is tried again in 5 minutes", error)
    }
    if (next !== null) this.#timer = setTimeout(() => this.update(), next)
  }

  async pause(): Promise<void> {
    this.#accepted = null
    clearTimeout(this.#timer)
    for (const { cancel } of this.#running.values()) cancel.abort()
    await Promise.all([...this.#running.values()].map(({ done }) => done))
    await this.#records.clearAll().catch((error) => console.error("hortusd: the DNS records for certificates could not be removed", error))
  }

  retry(name: string): void {
    const { connection } = this.#accepted ?? {}
    if (!connection || connection !== this.#current()) throw notConnected()
    const order = latestOrder(this.#ctx, name)
    if (this.#running.has(order?.name ?? name)) return
    if (!order?.error || !this.#wanted().includes(order.name)) {
      throw conflict("There is no failed certificate to try again here. Reload the page to see how it is now.")
    }
    if (!acmeAccount(this.#ctx)?.terms_accepted) throw conflict("Accept the terms of the certificate authority in the Relay settings first.")
    const from = this.#retryableFrom(order)
    if (from > Date.now()) {
      throw new ApiError(
        429,
        "rate_limited",
        `hortus can't ask for this certificate again yet, because the certificate authority or the Relay would then refuse it for longer. Try again ${inTime(from - Date.now())}.`,
      )
    }
    this.#ctx.db.tx(() => this.#ctx.db.run("UPDATE relay_acme_orders SET retry_at = ? WHERE id = ?", nowIso(), order.id))
    this.update()
  }

  #retryableFrom({ name, directory_url, error, held_until }: RelayAcmeOrderRow): number {
    const challenge = this.#challengeFor(name, error)
    const cost = challenge === "tls-alpn-01" && this.#hasFallback(name) ? 2 : 1
    const atLimit = this.#ctx.db.get<{ started: string }>(
      "SELECT started FROM relay_acme_orders WHERE name = ? AND directory_url = ? AND started > ? AND started <= ? ORDER BY started DESC LIMIT 1 OFFSET ?",
      name,
      directory_url,
      before(HOUR_MS),
      nowIso(),
      MOST_AN_HOUR_BY_HAND - cost,
    )
    return Math.max(atLimit ? timeOf(atLimit.started) + HOUR_MS : 0, timeOf(held_until), challenge === "dns-01" ? this.#dns01PausedUntil(name) : 0)
  }

  get #running() {
    return this.#ctx.runtime.acmeOrders
  }

  get #console(): string {
    return new URL(this.#ctx.config.console.base_url).hostname
  }

  #kindOf(name: string): Kind {
    return name.startsWith("*.") ? "wildcard" : name === this.#console ? "console" : "site"
  }

  #passedThrough(sites: Routes["web_sites"], capabilities: ReadonlySet<Capability>): string[] {
    const atEdge = capabilities.has("l7_public_edge")
    return sites.filter(({ visibility }) => visibility === "private" || !atEdge).map(({ subdomain }) => `${subdomain}.${this.#ctx.config.web.base_domain}`)
  }

  #wanted(): string[] {
    if (!this.#accepted) return []
    const { connection, names } = this.#accepted
    const { base_domain } = this.#ctx.config.web
    const consoleHost = names.has(this.#console) ? [this.#console] : []
    const wildcard = `*.${base_domain}`
    if (connection.capabilities.has("dns01_wildcard")) return [...consoleHost, ...(base_domain ? [wildcard] : [])]
    const routed = buildRoutes(this.#ctx, connection.capabilities).web_sites
    const sites = this.#passedThrough(routed, connection.capabilities).filter((name) => names.has(name))
    const earlier = this.#ctx.db.get<Validity>("SELECT * FROM relay_certificates WHERE name = ? ORDER BY not_after DESC LIMIT 1", wildcard)
    if (!earlier || Date.now() >= renewalOf(earlier) || sites.length === 0) return [...consoleHost, ...sites]
    this.#announceNames(renewalOf(earlier))
    return consoleHost
  }

  #startDue(): number | null {
    const wanted = this.#wanted()
    const { db, config } = this.#ctx
    const { directory_url } = config.relay.acme
    for (const [name, { cancel, directoryUrl }] of this.#running) if (!wanted.includes(name) || directoryUrl !== directory_url) cancel.abort()
    if (!this.#accepted || this.#accepted.connection !== this.#current()) return null

    const account = acmeAccount(this.#ctx)
    const byName = <T extends { name: string }>(rows: T[]) => new Map(rows.map((row) => [row.name, row]))
    const certificates = byName(db.all<Validity>("SELECT * FROM relay_certificates WHERE directory_url = ?", directory_url))
    const latest = byName(
      db.all<Latest>(
        "SELECT name, retry_at, error, MAX(id) FROM relay_acme_orders WHERE directory_url = ? AND started <= ? GROUP BY name",
        directory_url,
        nowIso(),
      ),
    )
    const now = Date.now()
    let next = CHECK_MS
    for (const name of wanted) {
      if (this.#running.has(name)) continue
      const { retry_at, error } = latest.get(name) ?? { retry_at: null, error: null }
      const certificate = certificates.get(name)
      const challenge = this.#challengeFor(name, error)
      const renewal = certificate ? renewalOf(certificate) : 0
      const due = Math.max(renewal, timeOf(retry_at), challenge === "dns-01" ? this.#dns01PausedUntil(name) : 0)
      if (due > now) {
        next = Math.min(next, due - now)
        if (renewal <= now && !account?.account_url) break
        continue
      }
      if (!account?.terms_accepted) {
        this.#askForTerms(directory_url)
        break
      }
      if (this.#running.size >= (account.account_url ? MOST_AT_ONCE : 1)) break
      const lastMinute = db.all<{ started: string }>(
        "SELECT started FROM relay_acme_orders WHERE started > ? AND started <= ? ORDER BY started DESC",
        before(MINUTE_MS),
        nowIso(),
      )
      if (lastMinute.length >= MOST_A_MINUTE) {
        next = Math.min(next, timeOf(lastMinute[MOST_A_MINUTE - 1]!.started) + MINUTE_MS - now)
        break
      }
      this.#start(name, challenge)
    }
    return next
  }

  #dns01PausedUntil(name: string): number {
    const { until } = this.#ctx.db.get<{ until: string | null }>(
      "SELECT MAX(held_until) AS until FROM relay_acme_orders WHERE started <= ? AND (error = 'dns01_rate_limited' OR (error = 'dns01_limit_exceeded' AND name = ?))",
      nowIso(),
      name,
    )!
    return timeOf(until)
  }

  #challengeFor(name: string, lastError: string | null): ChallengeType {
    const fallsBack = lastError === "tls-alpn-01_failed" && this.#hasFallback(name)
    return this.#kindOf(name) === "wildcard" || fallsBack ? "dns-01" : "tls-alpn-01"
  }

  #hasFallback(name: string): boolean {
    return this.#kindOf(name) === "console" && !!this.#accepted?.connection.capabilities.has("dns01_wildcard")
  }

  #start(name: string, challenge: ChallengeType): void {
    const order = this.#record(name)
    const cancel = new AbortController()
    const done = this.#run(name, challenge, order, cancel.signal)
      .catch((error) => console.error(`hortusd: the order of a certificate for ${name} could not be recorded`, error))
      .finally(() => {
        this.#running.delete(name)
        this.update()
      })
    this.#running.set(name, { directoryUrl: order.directory_url, cancel, done })
  }

  #record(name: string): RelayAcmeOrderRow {
    const { db, config } = this.#ctx
    const { directory_url } = config.relay.acme
    return db.tx(() => {
      const latest = db.get<RelayAcmeOrderRow>(
        "SELECT * FROM relay_acme_orders WHERE name = ? AND directory_url = ? ORDER BY id DESC LIMIT 1",
        name,
        directory_url,
      )
      const failures = (latest?.failures ?? 0) + 1
      const retryAt = after(retryDelay(failures))
      if (latest?.order_url && latest.started > before(RESUMABLE_MS)) {
        db.run(
          "UPDATE relay_acme_orders SET started = MIN(started, ?), failures = ?, retry_at = ?, error = NULL WHERE id = ?",
          nowIso(),
          failures,
          retryAt,
          latest.id,
        )
        return { ...latest, failures }
      }
      db.run(
        "DELETE FROM relay_acme_orders WHERE started < ? AND (retry_at < ? OR (name = ? AND directory_url = ?))",
        before(HOUR_MS),
        before(RESUMABLE_MS),
        name,
        directory_url,
      )
      return db.get<RelayAcmeOrderRow>(
        "INSERT INTO relay_acme_orders (name, directory_url, started, failures, retry_at) VALUES (?, ?, ?, ?, ?) RETURNING *",
        name,
        directory_url,
        nowIso(),
        failures,
        retryAt,
      )!
    })
  }

  async #run(name: string, challenge: ChallengeType, order: RelayAcmeOrderRow, cancelled: AbortSignal): Promise<void> {
    const ctx = this.#ctx
    const late = new AbortController()
    const timer = setTimeout(() => late.abort(new OrderError("timeout", "It took longer than 5 minutes.")), ORDER_MS)
    const signal = AbortSignal.any([cancelled, late.signal])
    try {
      const certificate = await obtain(await this.#authority(signal), {
        name,
        challenge,
        signal,
        issuing: order.order_url ? { url: order.order_url, key: openKey(ctx, order.encrypted_private_key!) } : null,
        onIssuing: ({ url, key }) =>
          ctx.db.run("UPDATE relay_acme_orders SET order_url = ?, encrypted_private_key = ? WHERE id = ?", url, sealKey(ctx, key), order.id),
        prove: async (answer, authorization) => {
          if (challenge === "dns-01") {
            if (this.#dns01PausedUntil(name) > Date.now()) throw new RequestError("refused", RECORDS_PAUSED, "dns01_rate_limited")
            await this.#records.publish(this.#kindOf(name) === "console" ? "console" : "web_base", answer, signal)
            return () => this.#records.withdraw(answer)
          }
          const context = await validationContext(authorization, answer)
          if (!this.#current()) throw new RequestError("closed", "The connection to the Relay was lost.")
          ctx.runtime.acmeChallenges.set(name, context)
          return () => ctx.runtime.acmeChallenges.delete(name)
        },
      })
      this.#onObtained(name, order, certificate)
    } catch (error) {
      if (!cancelled.aborted) this.#onFailed(name, order, error as Error)
      else if (this.#retryableFrom(order) <= Date.now()) {
        ctx.db.run("UPDATE relay_acme_orders SET failures = failures - 1, retry_at = ? WHERE id = ?", nowIso(), order.id)
      }
    } finally {
      clearTimeout(timer)
    }
  }

  async #authority(signal: AbortSignal): Promise<Authority> {
    const authority = configuredAuthority(this.#ctx)
    if (authority.accountUrl) return authority
    const accountUrl = await register(authority, signal)
    saveAcmeAccountUrl(this.#ctx, accountUrl, authority.directoryUrl)
    this.update()
    return { ...authority, accountUrl }
  }

  #onObtained(name: string, order: RelayAcmeOrderRow, { key, chain, notBefore, notAfter }: Certificate): void {
    const { db } = this.#ctx
    db.tx(() => {
      db.run(
        `INSERT OR REPLACE INTO relay_certificates (name, directory_url, encrypted_private_key, chain, not_before, not_after) VALUES (?, ?, ?, ?, ?, ?)`,
        name,
        order.directory_url,
        sealKey(this.#ctx, key),
        chain,
        notBefore.toISOString(),
        notAfter.toISOString(),
      )
      db.run("DELETE FROM relay_certificates WHERE not_after < ?", before(KEEP_EXPIRED_MS))
      db.run(
        "UPDATE relay_acme_orders SET failures = 0, retry_at = ?, error = NULL, order_url = NULL, encrypted_private_key = NULL WHERE id = ?",
        after(Math.max((notAfter.getTime() - notBefore.getTime()) / 3, HOUR_MS)),
        order.id,
      )
      if (this.#kindOf(name) !== "site") clearAlerts(this.#ctx, `certificate:${this.#kindOf(name)}`)
    })
    console.log(`hortusd: got a certificate for ${name}, valid until ${notAfter.toISOString()}`)
  }

  #onFailed(name: string, order: RelayAcmeOrderRow, error: Error): void {
    const { db } = this.#ctx
    if (!(error instanceof OrderError || error instanceof RequestError || error instanceof DialError)) {
      console.error(`hortusd: ordering a certificate for ${name} failed`, error)
    }
    const code = codeOf(error)
    if (code === "gone") {
      db.run(
        "UPDATE relay_acme_orders SET failures = failures - 1, retry_at = ?, order_url = NULL, encrypted_private_key = NULL WHERE id = ?",
        nowIso(),
        order.id,
      )
      return
    }
    if (code === "accountDoesNotExist") saveAcmeAccountUrl(this.#ctx, null, order.directory_url)
    const asked = error instanceof OrderError && error.retryAfterS ? error.retryAfterS * 1000 : (HOLD_MS[code] ?? 0)
    const hold = Math.min(asked, LONGEST_HOLD_MS)
    const fallsBack = code === "tls-alpn-01_failed" && this.#challengeFor(name, code) === "dns-01"
    const retryAt = after(fallsBack ? 0 : Math.max(retryDelay(order.failures), hold))
    db.tx(() => db.run("UPDATE relay_acme_orders SET retry_at = ?, held_until = ?, error = ? WHERE id = ?", retryAt, hold ? after(hold) : null, code, order.id))
    console.warn(`hortusd: no certificate for ${name}, next attempt ${fallsBack ? "now with DNS-01" : `at ${retryAt}`}: ${error.message}`)
    if (!fallsBack) this.#report(name, code, error.message)
  }

  #report(name: string, code: string, problem: string): void {
    const kind = this.#kindOf(name)
    const { wanted, effect } = {
      wildcard: {
        wanted: `for the web apps (${name})`,
        effect: `Until it succeeds, private web apps can't be opened. If this lasts, turn “${RELAY_SETTING_LABELS.sharedCertificate}” off in the Relay settings. Each app then gets its own, but the names of all apps appear in public certificate logs.`,
      },
      console: { wanted: `for the Console (${name})`, effect: "Until it succeeds, the Console can't be opened through the Relay." },
      site: { wanted: `for the web app at ${name}`, effect: "Until it succeeds, the app can't be opened." },
    }[kind]
    const valid = this.#ctx.db.get<Validity>(
      "SELECT * FROM relay_certificates WHERE name = ? AND not_after > ? ORDER BY not_after DESC LIMIT 1",
      name,
      nowIso(),
    )
    const left = valid ? Date.parse(valid.not_after) - Date.now() : 0
    const urgency = !valid ? "now" : left < EXPIRES_SOON_MS ? "soon" : "later"
    const reason = /[.!?]$/.test(problem) ? problem : `${problem}.`
    const title = `hortus couldn't get a certificate ${wanted}. ${reason} hortus keeps trying. ${valid ? `The current one works until ${dateOf(Date.parse(valid.not_after))}.` : effect}`
    if (kind === "site") alertAdmins(this.#ctx, "certificate:site", title, "day")
    else alertAdmins(this.#ctx, `certificate:${kind}:${code}:${urgency}`, title, "once")
  }

  #askForTerms(directoryUrl: string): void {
    const title = `hortus can't get or renew the certificates it needs behind the Relay, because nobody has accepted the terms of service of the certificate authority ${new URL(directoryUrl).host} yet. Accept them in the Relay settings, or run "hortus relay enroll".`
    alertAdmins(this.#ctx, `terms:${directoryUrl}`, title, "once")
  }

  #announceNames(from: number): void {
    const [cause, remedy] = this.#ctx.config.relay.acme.prefer_dns01_wildcard
      ? ["The Relay no longer lets hortus get one certificate for all web apps", "ask the Relay's operator to turn that on again"]
      : [`“${RELAY_SETTING_LABELS.sharedCertificate}” is off in the Relay settings`, "turn it on again"]
    const title = `${cause}, so from ${dateOf(from)} on hortus gets a certificate for each app. The names of all apps, private ones too, then appear in public certificate logs. To prevent that, ${remedy} before then.`
    alertAdmins(this.#ctx, "certificate-names", title, "day")
  }
}
