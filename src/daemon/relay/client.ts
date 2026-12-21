import { sleep } from "../abortable.ts"
import type { Ctx } from "../context.ts"
import { getUser, isSysAdmin } from "../core/acl.ts"
import { alertAdmins, clearAlerts } from "../core/alerts.ts"
import { applyHardBlocked } from "../core/egress.ts"
import { nowIso } from "../crypto.ts"
import { conflict } from "../errors.ts"
import { ConnectError, openConnection, trustSettings, type CloseCause, type RelayConnection, type RelayMessage, type Reports } from "./connection.ts"
import { DomainChecks } from "./domain-checks.ts"
import { applyStatus } from "./domains.ts"
import { CAPABILITIES, type Capability } from "./messages.ts"
import { CertificateOrders } from "./orders.ts"
import { CachePurges } from "./purges.ts"
import { addsDomain, applyReply, buildRoutes, exposures, removesExposure, type Routes } from "./routes.ts"
import { activeEnrollment, cancelLeaving, finishLeaving, isOwnConnId, savePolicy, startLeaving } from "./store.ts"
import type { RelayStream } from "./tunnel.ts"

const FIRST_STEP_MS = 1000
const LAST_STEP_MS = 15 * 60_000
const USUAL_S = 30
const LONG_S = 15 * 60
const COLLECT_MS = 50
const DRAIN_MS = 150_000
const DRAIN_MARGIN_MS = 15_000
const MOST_CONNECTIONS = 4
const LAST_ANSWERS_MS = 500
const LEAVE_FOR_MS = 7 * 24 * 3_600_000
const STOP_MS = 4_000
const IN_A_ROW = 3
const OUTAGE_MS = 3_600_000

export const CLEARED_WHEN_PROVEN = "connection:"
const CONNECTED_TWICE =
  "Another server connected to the Relay as this one, for example a copy or a restored backup, so the Relay disconnected this one. Stop hortus on the other server, or enroll one of the two again."
const DISAGREE =
  "hortus and the Relay don't understand each other: three connections in a row ended with an error. Update hortus, and ask the Relay's operator to update the Relay."
const RELAY_FAILS =
  "The Relay has a problem of its own: it failed three connections in a row. hortus keeps trying. If web addresses stay unreachable, ask the Relay's operator to look into it."
const OUTAGE = "hortus hasn't been connected to the Relay for an hour, so this server can't be reached through it."
const MAY_STILL_HOLD = "so the Relay may still hold this server's addresses and custom domains. Ask the Relay's operator to remove them."

type Reaction = { random: boolean; seconds: number; alert: "once" | "day" | null }

export function reactionTo(cause: CloseCause, byOwnConnection: boolean): Reaction {
  const random = (seconds: number, alert: Reaction["alert"] = null) => ({ random: true, seconds, alert })
  const fixed = (seconds: number, alert: Reaction["alert"] = null) => ({ random: false, seconds, alert })
  const asked = (seconds: number, most: number) => fixed(Math.min(Math.max(seconds, 1), most))
  switch (cause.kind) {
    case "clock":
      return random(60)
    case "certificate":
      return random(LONG_S, "once")
    case "wrong_protocol":
    case "missing_capability":
    case "config_mismatch":
      return fixed(LONG_S, "once")
    case "auth_error":
      if (cause.code !== "rate_limited") return fixed(LONG_S, "once")
      return cause.retryAfterS === null ? random(60) : asked(cause.retryAfterS, LONG_S)
    case "http_status":
      return cause.retryAfterS === null ? random(USUAL_S) : asked(cause.retryAfterS, cause.status === 503 ? USUAL_S : LONG_S)
    case "goaway":
      if (cause.code === "superseded" && !byOwnConnection) return fixed(LONG_S, "day")
      return cause.code === "instance_suspended" || cause.code === "instance_revoked" ? fixed(LONG_S, "once") : random(USUAL_S)
    default:
      return random(USUAL_S)
  }
}

type Link = {
  connection: RelayConnection
  openedAt: number
  since: string
  drainedUntil: number | null
  mustBeReplaced: boolean
  replacedAt: number | null
  lastStreamAt: number
}
type Goal = "connect" | "leave" | "rest"
type Delay = () => number
type Repeated = "disagree" | "relay_fails" | "upgrade_refused"

const at = () => performance.now()
const log = ({ message, detail }: CloseCause) => console.warn(`hortusd: ${message}${detail ? ` (${detail})` : ""}`)
const isOpen = ({ connection }: Link) => !connection.closing
const tellSystemAdmins = (ctx: Ctx) =>
  ctx.runtime.broadcast("changed", {}, ({ userId }) => {
    const user = getUser(ctx, userId)
    return !!user && isSysAdmin(user)
  })
const sameCapabilities = (a: RelayConnection, b: RelayConnection) => [...a.capabilities].join() === [...b.capabilities].join()

export class RelayClient {
  readonly #ctx: Ctx
  readonly #passThrough: (stream: RelayStream) => void
  readonly #edge: (stream: RelayStream, from: RelayConnection) => void
  readonly #certificates: CertificateOrders
  readonly #purges: CachePurges
  readonly #domainChecks: DomainChecks
  problem: string | null = null
  refusesSsh = false
  #told = ""
  #identity: string | undefined
  #goal: Goal = "rest"
  #stopped = false
  #links: Link[] = []
  #current: Link | null = null
  #attempt: { abort: AbortController; done: Promise<void> } | null = null
  #retry: NodeJS.Timeout | null = null
  #collecting: NodeJS.Timeout | null = null
  #draining: NodeJS.Timeout | undefined
  #outage: NodeJS.Timeout | undefined

  #revision = 0
  #sent: { routes: Routes; text: string; exposed: Set<string> } | null = null
  #resend = false
  #exposed = new Set<string>()

  #clock = 0
  #stepMs = FIRST_STEP_MS
  #stepRaisedAt = 0
  #alertedAt = 0
  readonly #inARow: Record<Repeated, number> = { disagree: 0, relay_fails: 0, upgrade_refused: 0 }

  constructor(ctx: Ctx, passThrough: (stream: RelayStream) => void, edge: (stream: RelayStream, from: RelayConnection) => void) {
    this.#ctx = ctx
    this.#passThrough = passThrough
    this.#edge = edge
    this.#certificates = new CertificateOrders(ctx, () => this.current)
    this.#purges = new CachePurges(ctx, () => this.current)
    this.#domainChecks = new DomainChecks(ctx, () => this.current)
  }

  get current(): RelayConnection | null {
    return this.#current?.connection ?? null
  }

  get connectedSince(): string | null {
    return this.#current?.since ?? null
  }

  reconnect(): void {
    if (this.#links.filter(isOpen).length >= MOST_CONNECTIONS) {
      throw conflict("hortus has just reconnected several times, and visitors may still use the older connections. Try again in a few minutes.")
    }
    if (this.#current) this.#current.mustBeReplaced = true
    this.settingsChanged()
  }

  settingsChanged(): void {
    this.#safely(() => {
      this.problem = null
      this.#setGoal()
      this.#cancelRetry()
      applyHardBlocked(this.#ctx)
      this.#update(this.#goal === "connect" ? () => 0 : this.#usual)
      if (this.#goal === "connect") this.#certificates.update()
    })
  }

  routesChanged(): void {
    if (this.#goal !== "connect") return
    this.#safely(() => {
      this.#update(this.#usual)
      this.#certificates.update()
      this.#purges.update()
    })
  }

  purgeCache(siteId: string, prefixes?: string[]): Promise<void> {
    return this.#purges.purge(siteId, prefixes)
  }

  checkDomain(siteId: string, domain: string): Promise<void> {
    return this.#domainChecks.check(siteId, domain)
  }

  retryCertificate(name: string): void {
    this.#certificates.retry(name)
  }

  async stop(sshClosed?: Promise<void>): Promise<void> {
    this.#stopped = true
    this.#cancelRetry()
    this.#stopCollecting()
    clearTimeout(this.#draining)
    clearTimeout(this.#outage)
    this.#attempt?.abort.abort()
    this.#purges.pause()
    const limit = setTimeout(() => this.#links.forEach(({ connection }) => connection.abort()), STOP_MS)
    await Promise.all([sshClosed, this.#certificates.pause()])
    const currentLast = [...this.#links.filter((link) => link !== this.#current), ...(this.#current ? [this.#current] : [])]
    for (const { connection } of currentLast) void connection.close("daemon_shutdown")
    await this.#attempt?.done
    await Promise.all(this.#links.map(({ connection }) => connection.closed))
    clearTimeout(limit)
  }

  #safely(task: () => void): void {
    if (this.#stopped) return
    try {
      task()
    } catch (error) {
      console.error("hortusd: the connection to the relay failed and is tried again", error)
      if (!this.#retry) this.#retryIn(this.#usual())
    }
    this.#watchForOutage()
    const state = JSON.stringify([this.connectedSince, this.problem, this.refusesSsh])
    if (state !== this.#told) this.#ctx.runtime.broadcast("changed", {})
    this.#told = state
  }

  #watchForOutage(): void {
    if (this.#goal === "connect" && !this.#current) {
      this.#outage ??= setTimeout(() => this.#safely(() => this.#reportOutage()), OUTAGE_MS)
    } else {
      clearTimeout(this.#outage)
      this.#outage = undefined
    }
  }

  #reportOutage(): void {
    const known = this.#ctx.db.get("SELECT key FROM relay_alerts WHERE key GLOB ? || '*'", CLEARED_WHEN_PROVEN)
    if (!known) this.#alert("outage", this.problem ? `${OUTAGE} ${this.problem}` : OUTAGE, "once")
  }

  #dropOldIdentity(): void {
    const identity = activeEnrollment(this.#ctx)?.public_key
    if (identity === this.#identity) return
    this.#identity = identity
    this.#attempt?.abort.abort()
    for (const { connection } of this.#links) {
      if (connection.closing) connection.abort()
      else void connection.close("drained")
    }
    this.#current = null
    this.#exposed.clear()
    this.#stepMs = FIRST_STEP_MS
    Object.assign(this.#inARow, { disagree: 0, relay_fails: 0, upgrade_refused: 0 })
  }

  #setGoal(): void {
    const goal = this.#wantedGoal()
    if (goal !== this.#goal) {
      this.#attempt?.abort.abort()
      this.#resend = true
      this.#purges.pause()
    }
    this.#goal = goal
  }

  #wantedGoal(): Goal {
    const enrollment = activeEnrollment(this.#ctx)
    if (this.#ctx.config.relay.enabled) {
      if (!enrollment) console.warn("hortusd: relay.enabled is true, but this server isn't enrolled with a relay yet")
      if (enrollment?.status === "leaving") cancelLeaving(this.#ctx)
      return enrollment ? "connect" : "rest"
    }
    if (enrollment?.status === "enrolled" && enrollment.joined) startLeaving(this.#ctx)
    return enrollment?.joined ? "leave" : "rest"
  }

  #update(delay: Delay): void {
    this.#dropOldIdentity()
    if (this.#goal === "rest") return this.#links.forEach(({ connection }) => void connection.close("drained"))
    if (this.#goal === "connect") {
      this.#revive()
      this.#sync()
      this.#closeDrained()
      if (!this.#needsConnection()) return
    } else if (this.#newestOpen()) {
      this.#cancelRetry()
      delay = () => 0
    }
    if (this.#attempt || this.#retry) return
    if (this.#goal === "leave" && Date.now() - Date.parse(activeEnrollment(this.#ctx)!.leaving_since!) >= LEAVE_FOR_MS) {
      return this.#endLeaving(`For 7 days hortus couldn't tell the Relay that this server no longer uses it, ${MAY_STILL_HOLD}`)
    }
    const ms = delay()
    if (ms > 0) return this.#retryIn(ms)
    const abort = new AbortController()
    this.#attempt = { abort, done: this.#run(abort.signal) }
  }

  #needsConnection(): boolean {
    if (!this.#current) return true
    const { connection, drainedUntil, mustBeReplaced } = this.#current
    const isOutdated = connection.offered.join() !== this.#capabilities().join() || connection.trusted !== trustSettings(this.#ctx.config.relay)
    return drainedUntil !== null || mustBeReplaced || isOutdated
  }

  #capabilities(): Capability[] {
    const { acme, l7_public_edge } = this.#ctx.config.relay
    return [
      "tls_alpn01",
      ...(acme.prefer_dns01_wildcard ? (["dns01_wildcard"] as const) : []),
      ...(l7_public_edge ? (["l7_public_edge", "custom_domains"] as const) : []),
    ]
  }

  #newestOpen(): Link | undefined {
    return this.#links.findLast(isOpen)
  }

  #retryIn(ms: number): void {
    this.#retry = setTimeout(() => {
      this.#retry = null
      this.#safely(() => {
        this.#setGoal()
        this.#update(() => 0)
      })
    }, ms)
  }

  #cancelRetry(): void {
    if (this.#retry) clearTimeout(this.#retry)
    this.#retry = null
  }

  #backoff(seconds: number): number {
    const ms = Math.random() * Math.min(this.#stepMs, seconds * 1000)
    this.#stepMs = Math.min(this.#stepMs * 2, LAST_STEP_MS)
    this.#stepRaisedAt = ++this.#clock
    return ms
  }

  readonly #usual: Delay = () => this.#backoff(USUAL_S)

  async #run(signal: AbortSignal): Promise<void> {
    const leaving = this.#goal === "leave"
    const outcome = await (leaving ? this.#leave(signal) : this.#open(signal)).catch((error: Error): CloseCause | null => {
      if (error instanceof ConnectError) {
        log(error.cause)
        return error.cause
      }
      if (signal.aborted) return null
      console.error("hortusd: connecting to the relay failed", error)
      return { kind: "lost", message: "hortus couldn't connect to the Relay because of an error of its own." }
    })
    this.#attempt = null
    this.#safely(() => {
      if (outcome && "connection" in outcome) return this.#onOpened(outcome)
      if (leaving && this.#goal === "leave" && outcome) return this.#onLeaveEnded(outcome)
      if (!outcome || leaving) return this.#update(this.#goal === "connect" ? () => 0 : this.#usual)
      this.#count("upgrade_refused", outcome.kind === "http_status" && isRefusal(outcome.status), outcome.message)
      this.#update(this.#react(outcome))
    })
  }

  async #open(signal: AbortSignal): Promise<Link> {
    const connection = await openConnection(this.#ctx, {
      capabilities: this.#capabilities(),
      replacing: this.#newestOpen()?.connection.connId ?? null,
      signal,
      onStream: (stream, from) => this.#onStream(stream, from),
      onMessage: (message, from) => this.#onMessage(message, from),
      onProven: (from) => this.#safely(() => this.#onProven(from)),
      onFirstRtt: () => tellSystemAdmins(this.#ctx),
    })
    const link = { connection, openedAt: ++this.#clock, since: nowIso(), drainedUntil: null, mustBeReplaced: false, replacedAt: null, lastStreamAt: 0 }
    this.#links.unshift(link)
    void connection.closed.then((cause) => {
      this.#links = this.#links.filter((other) => other !== link)
      this.#safely(() => this.#onClosed(link, cause))
    })
    return link
  }

  async #leave(signal: AbortSignal): Promise<CloseCause> {
    await this.#certificates.pause()
    if (this.#newestOpen()) await sleep(LAST_ANSWERS_MS, signal)
    signal.throwIfAborted()
    const { connection } = this.#newestOpen() ?? (await this.#open(signal))
    return connection.close("instance_leaving")
  }

  #onOpened(link: Link): void {
    this.#count("upgrade_refused", false, "")
    applyHardBlocked(this.#ctx)
    if (this.#goal === "connect") this.#makeCurrent(link)
    this.#update(this.#usual)
  }

  #onLeaveEnded(cause: CloseCause): void {
    const forgotten = (cause.kind === "auth_error" && cause.code === "unknown_instance") || (cause.kind === "goaway" && cause.code === "instance_revoked")
    if (cause.kind === "left" || forgotten) return this.#endLeaving(null)
    if (cause.kind === "wrong_protocol" || (cause.kind === "auth_error" && cause.code !== "rate_limited")) {
      return this.#endLeaving(`The Relay refused this server when hortus wanted to tell it that Relay use is off, ${MAY_STILL_HOLD} ${cause.message}`)
    }
    this.#update(this.#react(cause))
  }

  #endLeaving(problem: string | null): void {
    this.#ctx.db.tx(() => {
      const key = `leaving:${activeEnrollment(this.#ctx)!.leaving_since}`
      finishLeaving(this.#ctx)
      this.problem = problem
      if (problem) alertAdmins(this.#ctx, key, problem, "once")
    })
    this.#goal = "rest"
    this.#update(this.#usual)
  }

  #onClosed(link: Link, cause: CloseCause): void {
    log(cause)
    const wasCurrent = link === this.#current
    if (wasCurrent) this.#current = null
    if (!wasCurrent || this.#goal !== "connect") return this.#update(this.#usual)
    const delay = this.#react(cause)
    this.#cancelRetry()
    const next = this.#links.findLast((other) => isOpen(other) && sameCapabilities(other.connection, link.connection))
    if (next) this.#makeCurrent(next)
    this.#update(delay)
  }

  #makeCurrent(link: Link): void {
    this.#current?.connection.stopWaitingForRoutes()
    this.#links = [...this.#links.filter((other) => other !== link), link]
    this.#current = link
    this.problem = null
    link.replacedAt = null
    link.mustBeReplaced = false
    this.#sent = null
  }

  #revive(): void {
    const link = this.#current ? null : this.#newestOpen()
    if (!link || !removesExposure(this.#exposed, exposures(buildRoutes(this.#ctx, new Set(CAPABILITIES))))) return
    this.#makeCurrent(link)
    link.mustBeReplaced = true
  }

  #sync(collected = false): void {
    if (!this.#current) return this.#stopCollecting()
    const { connection } = this.#current
    const routes = buildRoutes(this.#ctx, connection.capabilities)
    const text = JSON.stringify(routes)
    const exposed = exposures(routes)
    if (this.#sent && !this.#resend && text === this.#sent.text) return this.#stopCollecting()
    if (this.#sent && !removesExposure(this.#sent.exposed, exposed)) {
      if (connection.routesUnanswered) return
      if (!collected && !this.#resend && !addsDomain(this.#sent.routes, routes)) return this.#collect()
    }
    this.#stopCollecting()
    this.#sent = { routes, text, exposed }
    this.#resend = false
    this.#exposed = new Set([...this.#exposed, ...exposed])
    connection.syncRoutes({ revision: ++this.#revision, ...routes })
  }

  #collect(): void {
    this.#collecting ??= setTimeout(() => {
      this.#collecting = null
      this.#safely(() => this.#sync(true))
    }, COLLECT_MS)
  }

  #stopCollecting(): void {
    if (this.#collecting) clearTimeout(this.#collecting)
    this.#collecting = null
  }

  #closeDrained(): void {
    clearTimeout(this.#draining)
    const margin = 3 * Math.max(...this.#links.map(({ connection }) => connection.heartbeatMs)) + DRAIN_MARGIN_MS
    const deadlines = this.#links.flatMap((link) => {
      if (link === this.#current || link.replacedAt === null || !isOpen(link)) return []
      const deadline = Math.max(link.drainedUntil ?? 0, link.replacedAt + DRAIN_MS, link.lastStreamAt + DRAIN_MS) + margin
      if (deadline > at()) return [deadline]
      void link.connection.close("drained")
      return []
    })
    if (!deadlines.length) return
    this.#draining = setTimeout(() => this.#safely(() => this.#closeDrained()), Math.ceil(Math.min(...deadlines) - at()))
  }

  #onStream(stream: RelayStream, from: RelayConnection): void {
    this.#links.find(({ connection }) => connection === from)!.lastStreamAt = at()
    if (stream.prelude.purpose === "WEB_PUBLIC_HTTP") this.#edge(stream, from)
    else this.#passThrough(stream)
  }

  #onMessage(message: RelayMessage, from: RelayConnection): void {
    const link = this.#links.find(({ connection }) => connection === from)
    if (message.type === "DRAIN") return this.#onDrain(link!, message.body)
    if (this.#stopped || this.#goal !== "connect" || link !== this.#current) return
    if (message.type === "REPORTS") return this.#useReports(message.body)
    const { routes, exposed } = this.#sent!
    this.#exposed = exposed
    this.refusesSsh = routes.console.ssh_enabled && !message.body.ssh_accepted
    applyReply(this.#ctx, routes, message.body, from.capabilities)
    this.#domainChecks.routesAccepted(from, routes, message.body)
    for (const other of this.#links) if (other !== link) other.replacedAt ??= at()
    this.#sync(true)
    this.#update(this.#usual)
    this.#certificates.routesAccepted(from, routes, message.body)
    this.#purges.routesAccepted(from, routes, message.body)
  }

  #useReports({ policy, statuses }: Reports): void {
    this.#ctx.db.tx(() => {
      if (policy) savePolicy(this.#ctx, policy)
      for (const status of statuses) applyStatus(this.#ctx, status)
    })
    if (!policy) return
    applyHardBlocked(this.#ctx)
    this.#resend = true
    this.#sync()
  }

  #onDrain(link: Link, { reason, grace_s }: { reason: string; grace_s: number }): void {
    console.log(`hortusd: the relay asked to move to a new connection (${reason})`)
    const atOnce = link.drainedUntil === null && link.connection.proven && link === this.#current
    link.drainedUntil = at() + grace_s * 1000
    this.#safely(() => {
      if (atOnce) this.#cancelRetry()
      this.#update(atOnce ? () => 0 : this.#usual)
    })
  }

  #onProven(connection: RelayConnection): void {
    const { openedAt } = this.#links.find((link) => link.connection === connection)!
    if (openedAt > this.#stepRaisedAt) this.#stepMs = FIRST_STEP_MS
    if (openedAt > this.#alertedAt) clearAlerts(this.#ctx, CLEARED_WHEN_PROVEN)
  }

  #react(cause: CloseCause): Delay {
    const superseded = cause.kind === "goaway" && cause.code === "superseded"
    const byOwn = superseded && cause.byConnId !== null && isOwnConnId(this.#ctx, cause.byConnId)
    const { random, seconds, alert } = reactionTo(cause, byOwn)
    if (cause.kind !== "closed" && cause.kind !== "left") this.problem = superseded && !byOwn ? CONNECTED_TWICE : cause.message
    const code = cause.kind === "goaway" || cause.kind === "auth_error" ? `:${cause.code}` : ""
    if (alert) this.#alert(`${cause.kind}${code}`, superseded ? CONNECTED_TWICE : cause.message, alert)
    if (cause.kind !== "refused" && cause.kind !== "certificate" && cause.kind !== "http_status") {
      this.#count("disagree", cause.kind === "violation" || (cause.kind === "goaway" && cause.code === "protocol_violation"), DISAGREE)
      this.#count("relay_fails", cause.kind === "unanswered" || (cause.kind === "goaway" && cause.code === "internal_error"), RELAY_FAILS)
    }
    return () => (random ? this.#backoff(seconds) : seconds * 1000)
  }

  #count(kind: Repeated, again: boolean, problem: string): void {
    this.#inARow[kind] = again ? this.#inARow[kind] + 1 : 0
    if (this.#inARow[kind] === IN_A_ROW) this.#alert(kind, problem, "once")
  }

  #alert(key: string, problem: string, every: "once" | "day"): void {
    this.#alertedAt = ++this.#clock
    alertAdmins(this.#ctx, every === "once" ? `${CLEARED_WHEN_PROVEN}${key}` : key, problem, every)
  }
}

const isRefusal = (status: number) => status >= 400 && status < 500 && status !== 429
