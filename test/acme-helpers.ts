import { randomInt } from "node:crypto"
import { subscribe } from "node:diagnostics_channel"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { duplexPair } from "node:stream"
import { afterEach, onTestFinished, vi } from "vitest"

import type { Ctx } from "../src/daemon/context.ts"
import { nowIso } from "../src/daemon/crypto.ts"
import { createApp } from "../src/daemon/http/app.ts"
import { RequestError, type RelayConnection } from "../src/daemon/relay/connection.ts"
import type { Capability, SyncRoutesAck } from "../src/daemon/relay/messages.ts"
import { CertificateOrders } from "../src/daemon/relay/orders.ts"
import { createPassthrough } from "../src/daemon/relay/passthrough.ts"
import { buildRoutes } from "../src/daemon/relay/routes.ts"
import { acceptAcmeTerms } from "../src/daemon/relay/store.ts"
import type { RelayStream } from "../src/daemon/relay/tunnel.ts"
import { createWebProxy } from "../src/daemon/web/proxy.ts"
import { startFakeAcme, type FakeAcme, type Internet } from "./fake-acme.ts"
import { testContext, world } from "./helpers.ts"
import { advance, APPS, CONSOLE, useFakeTime } from "./relay-helpers.ts"

const asking = new Set<unknown>()
const done = (message: unknown) => void asking.delete((message as { request: unknown }).request)
subscribe("undici:request:create", (message) => void asking.add((message as { request: unknown }).request))
subscribe("undici:request:trailers", done)
subscribe("undici:request:error", done)

// Fills Node's cache of random numbers. Otherwise acme-client's first call waits for the thread pool, which idle() doesn't see.
randomInt(2)

let computing = 0
for (const method of ["digest", "exportKey", "generateKey", "importKey", "sign", "verify"] as const) {
  const original = crypto.subtle[method].bind(crypto.subtle) as (...args: unknown[]) => Promise<never>
  crypto.subtle[method] = async (...args: unknown[]) => {
    computing++
    return original(...args).finally(() => computing--)
  }
}

export const WILDCARD = `*.${APPS}`
export const ALL: Capability[] = ["tls_alpn01", "dns01_wildcard", "l7_public_edge"]
export const BY_NAME: Capability[] = ["tls_alpn01", "l7_public_edge"]

const NO_DATABASE = { all: () => [], get: () => undefined, run: () => {}, tx: () => {} }
const UNDICI_TICK_MS = 1000
const LONGEST_TIMER_MS = 2 ** 31 - 1
const stops: (() => Promise<void>)[] = []

export const stopAfterTest = (stop: () => Promise<void>) => void stops.push(stop)

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop()
  if (vi.isFakeTimers()) await advance(UNDICI_TICK_MS)
})

export async function authorityFor(ctx: Ctx, internet: Internet): Promise<{ acme: FakeAcme; idle: () => boolean }> {
  const acme = await startFakeAcme(internet)
  onTestFinished(() => acme.stop())
  const bundle = join(ctx.paths.home, "acme-ca.pem")
  writeFileSync(bundle, acme.root.cert)
  Object.assign(ctx.config.relay.acme, { directory_url: acme.directoryUrl, ca_bundle: bundle })

  return { acme, idle: () => asking.size <= acme.hanging && computing === 0 && acme.busy === 0 }
}

export async function settle(idle: () => boolean): Promise<void> {
  for (let quiet = 0; quiet < 6;) {
    await new Promise((resolve) => setImmediate(resolve))
    quiet = idle() ? quiet + 1 : 0
  }
}

export async function passTime(ms: number, idle: () => boolean): Promise<void> {
  await settle(idle)
  for (let left = ms; left >= 0; left -= LONGEST_TIMER_MS) {
    let over = false
    setTimeout(() => (over = true), Math.min(left, LONGEST_TIMER_MS))
    while (!over) {
      await vi.advanceTimersToNextTimerAsync()
      await settle(idle)
    }
  }
}

export function reachable(ctx: Ctx): Internet["open"] {
  const passThrough = createPassthrough(ctx, createApp(ctx).fetch, createWebProxy(ctx), null)
  return ({ purpose, name }) => {
    const [visitor, daemon] = duplexPair()
    const prelude = { purpose, name, address: "203.0.113.7", port: 4711 }
    passThrough(Object.assign(daemon, { prelude, reset: () => daemon.destroy() }) as unknown as RelayStream)
    return visitor.once("close", () => daemon.destroy())
  }
}

export type Asked = { type: "ACME_DNS01_SET" | "ACME_DNS01_CLEAR"; target: string; txt_value: string; at: number }
type Reply = { ok: true; propagated_hint_ms: number }

export const refused = (code: string) => new RequestError("refused", `The relay refused it (${code}).`, code)

export function fakeRecords() {
  const asked: Asked[] = []
  const published = new Map<string, string>()
  const made = {
    asked,
    published,
    hintMs: 0,
    answers: (() => undefined) as (asked: Asked) => Promise<unknown> | undefined,
    connection(capabilities: Capability[]): RelayConnection {
      const request = async (type: Asked["type"], body: { target: string; txt_value: string }): Promise<Reply> => {
        const { target, txt_value } = body
        const question = { type, target, txt_value, at: Date.now() }
        asked.push(question)
        await made.answers(question)
        const fqdn = `_acme-challenge.${target === "console" ? CONSOLE : APPS}`
        if (type === "ACME_DNS01_SET") published.set(txt_value, fqdn)
        else published.delete(txt_value)
        return { ok: true, propagated_hint_ms: made.hintMs }
      }
      return { capabilities: new Set(capabilities), request } as unknown as RelayConnection
    },
  }
  return made
}

export async function orderWorld() {
  const ctx = testContext()
  ctx.config.console.base_url = `https://${CONSOLE}`
  ctx.config.web.base_domain = APPS
  const people = world(ctx)
  const records = fakeRecords()
  const txt = (fqdn: string) => [...records.published].flatMap(([value, name]) => (name === fqdn ? [value] : []))
  const { acme, idle } = await authorityFor(ctx, { txt, open: reachable(ctx) })
  acceptAcmeTerms(ctx)
  useFakeTime()

  let current: RelayConnection | null = null
  type Process = { orders: CertificateOrders; killed: boolean }
  const startProcess = (): Process => {
    const started: Process = { killed: false } as Process
    const own = Object.create(ctx, { db: { get: () => (started.killed ? NO_DATABASE : ctx.db) } }) as Ctx
    started.orders = new CertificateOrders(own, () => (started.killed ? null : current))
    return started
  }
  let running = startProcess()
  ctx.runtime.relay = { routesChanged: () => running.orders.update() } as Ctx["runtime"]["relay"]
  stopAfterTest(() => running.orders.pause())

  const kill = async () => {
    running.killed = true
    await running.orders.pause()
    ctx.runtime.acmeOrders.clear()
    ctx.runtime.acmeChallenges.clear()
    current = null
    running = startProcess()
  }
  const restart = async () => {
    await running.orders.pause()
    current = null
    running = startProcess()
  }
  const connect = (capabilities = ALL) => (current = records.connection(capabilities))
  const acknowledge = ({ console_accepted = true, rejected = [] as string[] } = {}) => {
    const routes = buildRoutes(ctx, current!.capabilities)
    const accepted = routes.web_sites.flatMap(({ site_id }) => (rejected.includes(site_id) ? [] : [site_id]))
    running.orders.routesAccepted(current!, routes, { console_accepted, accepted } as SyncRoutesAck)
  }
  const join = (capabilities?: Capability[]) => {
    connect(capabilities)
    acknowledge()
  }
  return {
    ...people,
    ctx,
    acme,
    idle,
    records,
    connect,
    acknowledge,
    join,
    kill,
    restart,
    disconnect: () => void (current = null),
    get orders() {
      return running.orders
    },
    pass: (ms: number) => passTime(ms, idle),
    ordered: () => acme.orders.map(({ name }) => name),
    alerts: () => ctx.db.all<{ title: string }>("SELECT title FROM notifications WHERE event_type = 'relay_problem'").map(({ title }) => title),
    valid: () => ctx.db.all<{ name: string }>("SELECT name FROM relay_certificates WHERE not_after > ? ORDER BY name", nowIso()).map(({ name }) => name),
  }
}
