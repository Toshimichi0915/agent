import { readFileSync } from "node:fs"
import { inspect } from "node:util"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

import { certificateView } from "../src/daemon/relay/certificates.ts"
import { RequestError } from "../src/daemon/relay/connection.ts"
import { acceptAcmeTerms, openKey } from "../src/daemon/relay/store.ts"
import { ALL, authorityFor, BY_NAME, orderWorld, refused, WILDCARD } from "./acme-helpers.ts"
import { problem } from "./fake-acme.ts"
import { createFakeCa } from "./fake-ca.ts"
import { addWebSite } from "./helpers.ts"
import { APPS, CONSOLE } from "./relay-helpers.ts"

const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

beforeEach(() => {
  for (const method of ["log", "warn", "error"] as const) vi.spyOn(console, method).mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

type World = Awaited<ReturnType<typeof orderWorld>>

const appsIn = (w: World, count: number) =>
  Array.from({ length: count }, (_, i) => addWebSite(w.ctx, w.teamWs, { subdomain: `app-${i}` })).map((_, i) => `app-${i}.${APPS}`)
const minutesOf = (w: World, name: string) => {
  const [first, ...rest] = w.acme.asked.filter((asked) => asked.name === name).map(({ at }) => at)
  return rest.map((at, i) => Math.round((at - [first!, ...rest][i]!) / MINUTE))
}

const CHECKS_AT_ONCE = 5
const CHECK_BACK_MS = 12 * MINUTE

function fewestChecksLeft(failedAt: number[]): number {
  let left = CHECKS_AT_ONCE
  return Math.min(...failedAt.map((at, i) => (left = Math.min(left + (at - (failedAt[i - 1] ?? at)) / CHECK_BACK_MS, CHECKS_AT_ONCE) - 1)))
}

describe("with dns01_wildcard", () => {
  test("one wildcard certificate covers every web app, and the Console gets its own", async () => {
    const w = await orderWorld()
    addWebSite(w.ctx, w.teamWs, { subdomain: "secret-project" })
    w.join()
    await w.pass(MINUTE)
    expect(w.valid()).toEqual([WILDCARD, CONSOLE])
    expect(w.acme.orders).toHaveLength(2)
    expect(w.acme.ordered(CONSOLE)).toMatchObject([{ challenge: "tls-alpn-01", status: "valid" }])
    expect(w.acme.ordered(WILDCARD)).toMatchObject([{ challenge: "dns-01", status: "valid" }])
    expect(w.records.asked).toMatchObject([
      { type: "ACME_DNS01_SET", target: "web_base" },
      { type: "ACME_DNS01_CLEAR", target: "web_base" },
    ])
    expect(w.records.published.size).toBe(0)
    expect(w.ctx.runtime.acmeChallenges.size).toBe(0)
    expect(w.alerts()).toEqual([])
  })

  test("without a web base domain only the Console gets a certificate", async () => {
    const w = await orderWorld()
    w.ctx.config.web.base_domain = null as never
    w.join()
    await w.pass(MINUTE)
    expect(w.ordered()).toEqual([CONSOLE])
  })

  test("the Console gets one only once the relay has accepted it", async () => {
    const w = await orderWorld()
    w.connect()
    w.acknowledge({ console_accepted: false })
    await w.pass(MINUTE)
    expect(w.ordered()).toEqual([WILDCARD])
    w.acknowledge()
    await w.pass(MINUTE)
    expect(w.ordered()).toEqual([WILDCARD, CONSOLE])
  })

  test("a failed wildcard order is tried again after 5 minutes, then more rarely up to once an hour, and never replaced by certificates that name apps", async () => {
    const w = await orderWorld()
    addWebSite(w.ctx, w.teamWs, { subdomain: "secret-project" })
    w.acme.onValidation = (order) => void (w.acme.refuses = order.name === WILDCARD ? "No TXT record" : null)
    w.join()
    await w.pass(6 * HOUR)
    expect(minutesOf(w, WILDCARD)).toEqual([5, 10, 20, 40, 60, 60, 60, 60])
    expect(new Set(w.ordered())).toEqual(new Set([CONSOLE, WILDCARD]))
    expect(w.alerts()).toEqual([
      expect.stringMatching(/web apps \(\*\.demo\.hortus\.app\).*No TXT record\. hortus keeps trying\..*“Wildcard HTTPS for private apps”/),
    ])
    expect(w.records.published.size).toBe(0)

    w.acme.onValidation = () => void (w.acme.refuses = null)
    await w.pass(HOUR)
    expect(w.valid()).toEqual([WILDCARD, CONSOLE])
  })

  test("admins hear about the next failure after a success", async () => {
    const w = await orderWorld()
    w.acme.refuses = "Not today"
    w.join(BY_NAME)
    await w.pass(MINUTE)
    expect(w.alerts()).toHaveLength(1)
    w.acme.refuses = null
    await w.pass(5 * MINUTE)
    expect(w.valid()).toEqual([CONSOLE])
    w.acme.refuses = "Not today either"
    await w.pass(61 * DAY)
    expect(w.alerts()).toEqual([
      expect.stringContaining("Not today."),
      expect.stringMatching(/Not today either\..* The current one works until \d{4}-\d\d-\d\d\.$/),
    ])
  })

  test("the Console falls back to DNS-01 at once when TLS-ALPN-01 fails, without bothering anyone", async () => {
    const w = await orderWorld()
    w.ctx.config.web.base_domain = null as never
    w.acme.onValidation = (order) => void (w.acme.refuses = order.challenge === "tls-alpn-01" ? "Connection refused" : null)
    w.join()
    await w.pass(MINUTE)
    expect(w.acme.orders).toMatchObject([
      { name: CONSOLE, challenge: "tls-alpn-01", status: "invalid" },
      { name: CONSOLE, challenge: "dns-01", status: "valid" },
    ])
    expect(w.records.asked.map(({ target }) => target)).toEqual(["console", "console"])
    expect(w.alerts()).toEqual([])
  })

  test("when both checks fail for the Console, the next pair waits", async () => {
    const w = await orderWorld()
    w.ctx.config.web.base_domain = null as never
    w.acme.refuses = "Nope"
    w.join()
    await w.pass(2.5 * HOUR)
    expect(w.acme.orders.map(({ challenge }) => challenge)).toEqual([
      "tls-alpn-01",
      "dns-01",
      "tls-alpn-01",
      "dns-01",
      "tls-alpn-01",
      "dns-01",
      "tls-alpn-01",
      "dns-01",
    ])
    expect(minutesOf(w, CONSOLE)).toEqual([0, 10, 0, 40, 0, 60, 0])
    expect(w.alerts()).toHaveLength(1)
  })

  test("after the relay's limit on records was reached, no record is asked for in the next 15 minutes", async () => {
    const w = await orderWorld()
    w.acme.onValidation = (order) => void (w.acme.refuses = order.challenge === "tls-alpn-01" ? "Connection refused" : null)
    w.records.answers = ({ target }) => (target === "web_base" ? Promise.reject(refused("dns01_rate_limited")) : undefined)
    w.join()
    await w.pass(14 * MINUTE)
    expect(w.records.asked).toHaveLength(1)
    w.records.answers = () => undefined
    await w.pass(2 * MINUTE)
    expect(w.valid()).toEqual([WILDCARD, CONSOLE])
    const [limited, next] = w.records.asked.map(({ at }) => at)
    expect(next! - limited!).toBeGreaterThanOrEqual(15 * MINUTE)
  })

  test("the same holds for an order that was already running when the limit was reached", async () => {
    const w = await orderWorld()
    let limit = () => {}
    w.acme.onValidation = (order) => void (w.acme.refuses = order.challenge === "tls-alpn-01" ? "Connection refused" : null)
    w.records.answers = () => new Promise((_resolve, reject) => (limit = () => reject(refused("dns01_rate_limited"))))
    w.acme.onRequest = (path) => {
      const [, kind, id] = path.split("/")
      const order = w.acme.orders[Number(id)]
      if (kind === "authorization" && order && w.acme.ordered(CONSOLE).indexOf(order) === 1) limit()
      return null
    }
    w.join()
    await w.pass(MINUTE)
    expect(w.acme.ordered(CONSOLE)).toHaveLength(2)
    expect(w.records.asked).toMatchObject([{ target: "web_base" }])
    w.records.answers = () => undefined
    await w.pass(16 * MINUTE)
    expect(w.valid()).toEqual([WILDCARD, CONSOLE])
  })

  test("after the relay's limit for a name was reached, no record is asked for it in the next 5 minutes", async () => {
    const w = await orderWorld()
    w.records.answers = () => Promise.reject(refused("dns01_limit_exceeded"))
    w.join()
    await w.pass(12 * MINUTE)
    const [first, second] = w.records.asked.map(({ at }) => at)
    expect(second! - first!).toBeGreaterThanOrEqual(5 * MINUTE)
  })
})

describe("without dns01_wildcard", () => {
  test("the Console and each accepted private app get their own certificate, public apps only if the relay doesn't serve them", async () => {
    const w = await orderWorld()
    const names = appsIn(w, 2)
    const rejected = addWebSite(w.ctx, w.teamWs, { subdomain: "refused" })
    addWebSite(w.ctx, w.teamWs, { subdomain: "off", enabled: false })
    addWebSite(w.ctx, w.teamWs, { subdomain: "public", visibility: "public" })
    w.connect(BY_NAME)
    w.acknowledge({ rejected: [rejected] })
    await w.pass(MINUTE)
    expect(w.valid().sort()).toEqual([...names, CONSOLE].sort())
    expect(w.acme.orders.every(({ challenge }) => challenge === "tls-alpn-01")).toBe(true)

    w.connect(["tls_alpn01"])
    w.acknowledge({ rejected: [rejected] })
    await w.pass(MINUTE)
    expect(w.valid()).toContain(`public.${APPS}`)
    expect(w.acme.orders).toHaveLength(4)
  })

  test("at most four orders run at once", async () => {
    const w = await orderWorld()
    appsIn(w, 9)
    let running = 0
    let most = 0
    w.acme.onValidation = async () => {
      most = Math.max(most, ++running)
      for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
      running--
    }
    w.join(BY_NAME)
    await w.pass(2 * MINUTE)
    expect(w.valid()).toHaveLength(10)
    expect(most).toBe(4)
  })

  test("at most 20 orders start within a minute, also across a restart", async () => {
    const w = await orderWorld()
    appsIn(w, 45)
    w.join(BY_NAME)
    for (let i = 0; i < 3; i++) {
      await w.pass(7 * SECOND)
      await w.kill()
      w.join(BY_NAME)
    }
    await w.pass(10 * MINUTE)
    expect(w.valid()).toHaveLength(46)
    const starts = w.acme.asked.map(({ at }) => at).sort((a, b) => a - b)
    const within = starts.map((start) => starts.filter((at) => at >= start && at < start + MINUTE).length)
    expect(Math.max(...within)).toBe(20)
  })

  test("an order is cancelled when its app becomes public or is turned off, and nothing is reported", async () => {
    const w = await orderWorld()
    const [published, off, kept] = ["published", "off", "kept"].map((subdomain) => addWebSite(w.ctx, w.teamWs, { subdomain }))
    w.acme.onRequest = (path) => (path.startsWith("/challenge/") ? "hang" : null)
    w.join(BY_NAME)
    await w.pass(2 * SECOND)
    expect([...w.ctx.runtime.acmeOrders.keys()].sort()).toEqual([CONSOLE, ...["kept", "off", "published"].map((app) => `${app}.${APPS}`)].sort())
    expect(w.acme.hanging).toBe(4)
    w.ctx.db.tx(() => w.ctx.db.run("UPDATE workspace_web_sites SET visibility = 'public' WHERE id = ?", published!))
    w.ctx.db.tx(() => w.ctx.db.run("UPDATE workspace_web_sites SET enabled = 0 WHERE id = ?", off!))
    await w.pass(0)
    expect([...w.ctx.runtime.acmeOrders.keys()].sort()).toEqual([CONSOLE, `kept.${APPS}`].sort())
    expect([...w.ctx.runtime.acmeChallenges.keys()].sort()).toEqual([CONSOLE, `kept.${APPS}`].sort())
    expect(w.alerts()).toEqual([])
    expect(kept).toBeTruthy()
  })

  test("turning an app off and on again orders its certificate again at once, but not over and over", async () => {
    const w = await orderWorld()
    const [name] = appsIn(w, 1)
    w.acme.onRequest = (path) => (path.startsWith("/challenge/") ? "hang" : null)
    w.join(BY_NAME)
    await w.pass(2 * SECOND)
    const turnOffAndOn = async () => {
      for (const enabled of [0, 1]) {
        w.ctx.db.tx(() => w.ctx.db.run("UPDATE workspace_web_sites SET enabled = ?", enabled))
        await w.pass(SECOND)
        w.acknowledge()
      }
      await w.pass(SECOND)
    }
    await turnOffAndOn()
    expect(w.acme.ordered(name!)).toHaveLength(2)
    for (let i = 0; i < 9; i++) await turnOffAndOn()
    expect(w.acme.ordered(name!)).toHaveLength(4)
  })

  test("an app that starts being published gets a certificate after the relay accepted it, not before", async () => {
    const w = await orderWorld()
    w.join(BY_NAME)
    await w.pass(MINUTE)
    const [name] = appsIn(w, 1)
    await w.pass(MINUTE)
    expect(w.ordered()).toEqual([CONSOLE])
    w.acknowledge()
    await w.pass(MINUTE)
    expect(w.ordered()).toEqual([CONSOLE, name])
  })

  test.each([
    [true, /^The Relay no longer lets hortus .*ask the Relay's operator/],
    [false, /^“Wildcard HTTPS for private apps” is off.*turn it on again/],
  ])("an earlier wildcard certificate is used until a third of its time is left, and admins are told once a day (setting %s)", async (preferred, notice) => {
    const w = await orderWorld()
    const names = appsIn(w, 2)
    w.join()
    await w.pass(MINUTE)
    w.ctx.config.relay.acme.prefer_dns01_wildcard = preferred
    w.join(BY_NAME)
    await w.pass(3 * DAY)
    expect(w.acme.orders).toHaveLength(2)
    const told = w.alerts()
    expect([3, 4]).toContain(told.length)
    expect(new Set(told)).toEqual(new Set([expect.stringMatching(notice)]))
    expect(told[0]).toMatch(/from \d{4}-\d\d-\d\d on .*public certificate logs/)
    await w.pass(56 * DAY)
    expect(w.acme.orders).toHaveLength(2)
    await w.pass(2 * DAY)
    expect(w.ordered().slice(2).sort()).toEqual([CONSOLE, ...names].sort())
  })

  test("nobody is told about names when no app would get a certificate", async () => {
    const w = await orderWorld()
    w.join()
    await w.pass(MINUTE)
    w.join(BY_NAME)
    await w.pass(2 * DAY)
    expect(w.alerts()).toEqual([])
  })

  test("admins hear about apps without a certificate at most once a day, even while others succeed", async () => {
    const w = await orderWorld()
    appsIn(w, 3)
    w.acme.onValidation = (order) => void (w.acme.refuses = order.name.startsWith("app-") && !order.name.startsWith("app-2") ? "No" : null)
    w.join(BY_NAME)
    await w.pass(23 * HOUR)
    expect(w.alerts()).toHaveLength(1)
    await w.pass(2 * HOUR)
    expect(w.alerts()).toHaveLength(2)
  })
})

describe("what starts an order", () => {
  test("only an answer to the routes, on the connection in use", async () => {
    const w = await orderWorld()
    appsIn(w, 1)
    const first = w.connect(BY_NAME)
    w.orders.update()
    await w.pass(HOUR)
    expect(w.ordered()).toEqual([])
    w.disconnect()
    w.orders.routesAccepted(first, { console: { host: CONSOLE, ssh_enabled: false }, web_sites: [] }, { console_accepted: true, accepted: [] } as never)
    await w.pass(HOUR)
    expect(w.ordered()).toEqual([])
  })

  test("never a visitor, however often they come", async () => {
    const w = await orderWorld()
    const [name] = appsIn(w, 1)
    w.acme.refuses = "Not today"
    w.join(BY_NAME)
    await w.pass(MINUTE)
    const before = w.acme.requests.length
    for (let i = 0; i < 50; i++)
      w.acme.internet
        .open({ purpose: "WEB_HTTP", name: name! })
        .on("error", () => {})
        .destroy()
    await w.pass(MINUTE)
    expect(w.acme.requests.length).toBe(before)
  })

  test("nothing is sent to an authority whose terms nobody has accepted", async () => {
    const w = await orderWorld()
    w.ctx.db.run("UPDATE relay_acme_accounts SET terms_accepted = NULL")
    w.join()
    await w.pass(DAY)
    expect(w.acme.requests).toEqual([])
    expect(w.alerts()).toEqual([
      expect.stringMatching(
        /terms of service of the certificate authority localhost:\d+ yet\. Accept them in the Relay settings, or run "hortus relay enroll"/,
      ),
    ])
    acceptAcmeTerms(w.ctx)
    await w.pass(MINUTE)
    expect(w.valid()).toEqual([WILDCARD, CONSOLE])
  })

  test("a certificate is renewed once a third of its time is left", async () => {
    const w = await orderWorld()
    w.join()
    await w.pass(MINUTE)
    await w.pass(59 * DAY)
    expect(w.acme.orders).toHaveLength(2)
    await w.pass(2 * DAY)
    expect(w.ordered().sort()).toEqual([WILDCARD, WILDCARD, CONSOLE, CONSOLE].sort())
    await w.pass(HOUR)
    expect(w.ctx.db.all("SELECT 1 FROM relay_certificates")).toHaveLength(2)
  })

  test("a certificate that nothing needs any more is forgotten a month after it expired", async () => {
    const w = await orderWorld()
    const [name] = appsIn(w, 1)
    w.join(BY_NAME)
    await w.pass(MINUTE)
    w.ctx.db.tx(() => w.ctx.db.run("UPDATE workspace_web_sites SET enabled = 0"))
    const stored = () => w.ctx.db.all<{ name: string }>("SELECT name FROM relay_certificates").map((row) => row.name)
    await w.pass(119 * DAY)
    expect(stored()).toContain(name)
    await w.pass(62 * DAY)
    expect(stored()).toEqual([CONSOLE])
  })

  test("certificates that are always about to expire don't lead to a loop of orders", async () => {
    const w = await orderWorld()
    w.acme.onValidation = () => void vi.setSystemTime(Date.now())
    w.acme.validityMs = -2 * DAY
    w.join(BY_NAME)
    await w.pass(6 * HOUR)
    expect(w.acme.orders.length).toBeLessThanOrEqual(10)
  })

  test("after a change of authority the new one is asked, the old certificates serve until then, and changing back orders nothing", async () => {
    const w = await orderWorld()
    w.join()
    await w.pass(MINUTE)
    const old = { ...w.ctx.config.relay.acme }
    const { acme: other, idle } = await authorityFor(w.ctx, w.acme.internet)
    acceptAcmeTerms(w.ctx)
    other.refuses = "Not yet"
    await w.pass(MINUTE)
    expect([other.orders.length, w.valid().length]).toEqual([3, 2])
    other.refuses = null
    await w.pass(HOUR)
    expect(w.valid()).toHaveLength(4)
    const before = [w.acme.orders.length, other.orders.length]
    Object.assign(w.ctx.config.relay.acme, old)
    w.orders.update()
    await w.pass(DAY)
    expect([w.acme.orders.length, other.orders.length]).toEqual(before)
    expect(idle()).toBe(true)
  })
})

test("a change of authority during an order cancels it, and the new authority is asked at once", async () => {
  const w = await orderWorld()
  w.acme.onRequest = (path) => (path.startsWith("/challenge/") ? "hang" : null)
  w.join()
  await w.pass(2 * SECOND)
  expect(w.acme.hanging).toBeGreaterThan(0)
  const { acme: other } = await authorityFor(w.ctx, w.acme.internet)
  acceptAcmeTerms(w.ctx)
  w.orders.update()
  await w.pass(MINUTE)
  expect(w.acme.hanging).toBe(0)
  expect(other.orders.map(({ name }) => name).sort()).toEqual([WILDCARD, CONSOLE].sort())
  const accounts = w.ctx.db.all<{ directory_url: string; account_url: string }>("SELECT directory_url, account_url FROM relay_acme_accounts")
  for (const { directory_url, account_url } of accounts) expect(new URL(account_url).origin).toBe(new URL(directory_url).origin)
  expect(accounts).toHaveLength(2)
})

describe("orders that fail or are interrupted", () => {
  test("a daemon that restarts over and over in the middle of an order doesn't order more often", async () => {
    const w = await orderWorld()
    w.acme.onRequest = (path) => (path.startsWith("/challenge/") ? "hang" : null)
    for (let i = 0; i < 120; i++) {
      w.join()
      await w.pass(MINUTE)
      await w.kill()
    }
    expect(w.acme.ordered(WILDCARD).length).toBeLessThanOrEqual(6)
    expect(w.acme.ordered(CONSOLE).length).toBeLessThanOrEqual(6)
    expect(w.acme.accounts).toHaveLength(1)
  })

  test("an order that a shutdown interrupts starts again at once after the restart", async () => {
    const w = await orderWorld()
    w.acme.onRequest = (path) => (path.startsWith("/challenge/") ? "hang" : null)
    w.join()
    await w.pass(SECOND)
    expect(w.ordered().sort()).toEqual([WILDCARD, CONSOLE].sort())
    await w.restart()
    expect(w.ctx.runtime.acmeOrders.size).toBe(0)
    w.acme.onRequest = () => null
    w.join()
    await w.pass(MINUTE)
    expect(w.valid()).toEqual([WILDCARD, CONSOLE])
    expect(w.alerts()).toEqual([])
  })

  test("a server that is restarted every minute in the middle of an order never gets blocked by Let's Encrypt's limit of 5 failed checks", async () => {
    const w = await orderWorld()
    w.acme.onRequest = (path) => (path.startsWith("/challenge/") ? "hang" : null)
    for (let minute = 0; minute < 8 * 60; minute++) {
      w.join()
      await w.pass(MINUTE)
      await w.restart()
    }
    for (const name of [CONSOLE, WILDCARD]) {
      const orders = w.acme.asked.filter((asked) => asked.name === name).map(({ at }) => at)
      expect(orders.length).toBeGreaterThan(8)
      expect(fewestChecksLeft(orders)).toBeGreaterThanOrEqual(0)
    }
  })

  test("after a crash in the middle of an order, it is known when hortus tries again", async () => {
    const w = await orderWorld()
    w.acme.onRequest = (path) => (path.startsWith("/challenge/") ? "hang" : null)
    w.join(BY_NAME)
    await w.pass(SECOND)
    await w.kill()
    const { isOrdering, error, retryAt } = certificateView(w.ctx, CONSOLE)
    expect({ isOrdering, error }).toEqual({ isOrdering: false, error: null })
    const wait = Date.parse(retryAt!) - Date.now()
    expect(wait).toBeGreaterThan(4 * MINUTE)
    expect(wait).toBeLessThanOrEqual(5 * MINUTE)
  })

  test("an order that was about to be issued when the daemon died is finished, not repeated", async () => {
    const w = await orderWorld()
    w.acme.onRequest = (path) => (path.startsWith("/order/") && w.acme.orders.some(({ certificateKey }) => certificateKey) ? "hang" : null)
    w.join(BY_NAME)
    await w.pass(10 * SECOND)
    expect(w.acme.orders).toMatchObject([{ name: CONSOLE, status: "valid" }])
    await w.kill()
    w.acme.onRequest = () => null
    w.join(BY_NAME)
    await w.pass(4 * MINUTE)
    expect(w.valid()).toEqual([])
    await w.pass(2 * MINUTE)
    expect(w.valid()).toEqual([CONSOLE])
    expect(w.acme.orders).toHaveLength(1)
  })

  test("an order the authority has forgotten is replaced by one new order", async () => {
    const w = await orderWorld()
    w.acme.onRequest = (path) => (path.startsWith("/order/") && w.acme.orders[0]?.certificateKey ? problem(404, "malformed", "No such order") : null)
    w.join(BY_NAME)
    await w.pass(10 * SECOND)
    await w.pass(5 * MINUTE)
    expect(w.acme.orders).toHaveLength(2)
    await w.pass(9 * MINUTE)
    expect(w.acme.orders).toHaveLength(2)
    await w.pass(2 * MINUTE)
    expect(w.acme.orders).toHaveLength(3)
  })

  test("chains that are all too weak don't lead to new orders for a week", async () => {
    const w = await orderWorld()
    w.acme.issuers = [await createFakeCa("Weak", "P-256", w.acme.root)]
    w.join(BY_NAME)
    await w.pass(DAY)
    vi.setSystemTime(Date.now() + 5 * DAY)
    await w.pass(2 * HOUR)
    expect(w.acme.orders).toHaveLength(1)
    expect(w.alerts()).toEqual([expect.stringContaining("weak key")])
    vi.setSystemTime(Date.now() + DAY)
    await w.pass(2 * HOUR)
    expect(w.acme.orders).toHaveLength(2)
  })

  test("an authority's Retry-After is kept across a restart, but no longer than a week", async () => {
    const w = await orderWorld()
    w.acme.onRequest = (path) => (path === "/new-order" ? problem(429, "rateLimited", "Too many certificates", { "retry-after": `${30 * 86400}` }) : null)
    w.join(BY_NAME)
    await w.pass(3 * DAY)
    await w.kill()
    w.join(BY_NAME)
    await w.pass(3.9 * DAY)
    const asked = () => w.acme.requests.filter((request) => request === "POST /new-order").length
    expect(asked()).toBe(1)
    await w.pass(DAY)
    expect(asked()).toBe(2)
  })

  test("a rate limit without a time means at least an hour", async () => {
    const w = await orderWorld()
    w.acme.onRequest = (path) => (path === "/new-order" ? problem(429, "rateLimited", "Too many") : null)
    w.join(BY_NAME)
    await w.pass(59 * MINUTE)
    expect(w.acme.requests.filter((request) => request === "POST /new-order")).toHaveLength(1)
  })

  test("while no account exists, only one name at a time asks for one", async () => {
    const w = await orderWorld()
    appsIn(w, 10)
    w.acme.onRequest = (path) => (path === "/account" ? problem(500, "serverInternal", "Down") : null)
    w.join(BY_NAME)
    await w.pass(14 * MINUTE)
    expect(w.acme.requests.filter((request) => request === "POST /account")).toHaveLength(2)
    w.acme.onRequest = () => null
    await w.pass(HOUR)
    expect(w.acme.accounts).toHaveLength(1)
    expect(w.valid()).toHaveLength(11)
  })

  test("an account the authority no longer knows is registered again", async () => {
    const w = await orderWorld()
    w.join(BY_NAME)
    await w.pass(MINUTE)
    w.acme.accounts.length = 0
    appsIn(w, 1)
    w.acknowledge()
    await w.pass(6 * MINUTE)
    expect(w.valid()).toHaveLength(2)
    expect(w.acme.accounts).toHaveLength(1)
  })

  test("an authority that doesn't answer ends an order after 5 minutes", async () => {
    const w = await orderWorld()
    w.acme.onRequest = (path) => (path === "/new-order" ? "hang" : null)
    w.join(BY_NAME)
    await w.pass(4.9 * MINUTE)
    expect(w.acme.hanging).toBe(1)
    await w.pass(0.2 * MINUTE)
    expect(w.acme.hanging).toBe(0)
    expect(w.alerts()).toEqual([expect.stringContaining("longer than 5 minutes")])
  })

  test("a lost connection to the relay fails the order once, and the next one waits for a new connection", async () => {
    const w = await orderWorld()
    w.acme.onValidation = () => {
      w.disconnect()
      w.acme.refuses = "Connection reset"
    }
    w.join(BY_NAME)
    await w.pass(DAY)
    expect(w.acme.orders).toHaveLength(1)
    w.acme.onValidation = () => void (w.acme.refuses = null)
    w.join(BY_NAME)
    await w.pass(MINUTE)
    expect(w.valid()).toEqual([CONSOLE])
  })

  test("the authority isn't asked to check a name while there is no connection to the relay", async () => {
    const w = await orderWorld()
    w.acme.onRequest = (path) => {
      if (path.startsWith("/authorization/")) w.disconnect()
      return null
    }
    w.join(BY_NAME)
    await w.pass(MINUTE)
    expect(w.acme.requests.some((request) => request.includes("/authorization/"))).toBe(true)
    expect(w.acme.requests.filter((request) => request.includes("/challenge/"))).toEqual([])
  })

  test("a clock that was far ahead doesn't block orders once it is right again", async () => {
    const w = await orderWorld()
    const now = Date.now()
    vi.setSystemTime(now + 3650 * DAY)
    w.acme.refuses = "Your clock is wrong"
    w.join(BY_NAME)
    await w.pass(MINUTE)
    vi.setSystemTime(now)
    w.acme.refuses = null
    w.join(BY_NAME)
    await w.pass(MINUTE)
    expect(w.valid()).toEqual([CONSOLE])
  })
})

describe("trying again by hand", () => {
  function countFailedChecks(w: World) {
    const checks: { name: string; at: number }[] = []
    w.acme.onValidation = ({ name }) => void checks.push({ name, at: Date.now() })
    return (name: string) => fewestChecksLeft(checks.filter((check) => check.name === name).map(({ at }) => at))
  }
  const refusalOf = (act: () => void) => {
    try {
      act()
    } catch (error) {
      return error as Error & { status: number }
    }
  }
  const order = (w: World, name: string) =>
    w.ctx.db.get<{ failures: number; retry_at: string }>("SELECT failures, retry_at FROM relay_acme_orders WHERE name = ? ORDER BY id DESC LIMIT 1", name)!

  test("a failed certificate is ordered at once, and the pause before the next attempt of hortus still grows", async () => {
    const w = await orderWorld()
    w.acme.refuses = "Connection refused"
    w.join(BY_NAME)
    await w.pass(MINUTE)
    expect(order(w, CONSOLE).failures).toBe(1)
    w.orders.retry(CONSOLE)
    await w.pass(MINUTE)
    expect(w.acme.orders).toHaveLength(2)
    expect(order(w, CONSOLE).failures).toBe(2)
    expect(Date.parse(order(w, CONSOLE).retry_at) - Date.now()).toBeGreaterThan(8 * MINUTE)
    w.acme.refuses = null
    w.orders.retry(CONSOLE)
    await w.pass(MINUTE)
    expect(w.valid()).toEqual([CONSOLE])
  })

  test.each([
    ["the Console, which is checked in two ways", ALL, CONSOLE],
    ["the shared certificate", ALL, WILDCARD],
    ["the Console, which is checked in one way", BY_NAME, CONSOLE],
  ])("an admin who tries again every minute never gets %s blocked by Let's Encrypt's limit of 5 failed checks", async (_, capabilities, name) => {
    const w = await orderWorld()
    const least = countFailedChecks(w)
    w.acme.refuses = "Connection refused"
    w.join(capabilities)
    const refused = new Set<string>()
    for (let minute = 0; minute < 8 * 60; minute++) {
      await w.pass(MINUTE)
      const error = refusalOf(() => w.orders.retry(name))
      if (error) refused.add(error.message)
    }
    expect(least(name)).toBeGreaterThanOrEqual(1)
    expect(w.acme.ordered(name).length).toBeGreaterThan(8 * 3)
    for (const message of refused) expect(message).toMatch(/Try again in \d+ minutes?\.$/)
    expect(refused.size).toBeGreaterThan(10)
  })

  test("the attempts of hortus itself count too, and the answer says from when it can be tried again", async () => {
    const w = await orderWorld()
    w.acme.refuses = "Connection refused"
    w.join(BY_NAME)
    await w.pass(36 * MINUTE)
    expect(w.acme.orders).toHaveLength(4)
    expect(refusalOf(() => w.orders.retry(CONSOLE))).toMatchObject({ status: 429, message: expect.stringContaining("Try again in 24 minutes.") })
    await w.pass(25 * MINUTE)
    w.orders.retry(CONSOLE)
    await w.pass(SECOND)
    expect(w.acme.orders).toHaveLength(5)
  })

  test("a pause that the authority asked for holds for people as well", async () => {
    const w = await orderWorld()
    w.acme.onRequest = (path) => (path === "/new-order" ? problem(429, "rateLimited", "Too many", { "retry-after": `${5 * 3600}` }) : null)
    w.join(BY_NAME)
    await w.pass(MINUTE)
    expect(refusalOf(() => w.orders.retry(CONSOLE))).toMatchObject({ status: 429, message: expect.stringContaining("Try again in 5 hours.") })
  })

  test("so does the relay's limit on DNS records, also when another certificate reached it", async () => {
    const w = await orderWorld()
    w.acme.refuses = "No TXT record"
    w.join()
    await w.pass(MINUTE)
    w.records.answers = () => Promise.reject(refused("dns01_rate_limited"))
    w.orders.retry(WILDCARD)
    await w.pass(MINUTE)
    expect(refusalOf(() => w.orders.retry(WILDCARD))).toMatchObject({ status: 429, message: expect.stringMatching(/Try again in 1[45] minutes\.$/) })
    expect(w.alerts().at(-1)).toContain("dns01_rate_limited")
  })

  test("it is refused where it can't help: without a failure, a connection or the authority's terms", async () => {
    const w = await orderWorld()
    w.join(BY_NAME)
    await w.pass(MINUTE)
    for (const name of [CONSOLE, WILDCARD, "unknown.example"]) expect(refusalOf(() => w.orders.retry(name))).toMatchObject({ status: 409 })
    w.acme.refuses = "Connection refused"
    const [app] = appsIn(w, 1)
    w.acknowledge()
    await w.pass(MINUTE)
    w.ctx.db.run("UPDATE relay_acme_accounts SET terms_accepted = NULL")
    expect(refusalOf(() => w.orders.retry(app!))).toMatchObject({ status: 409, message: expect.stringContaining("Accept the terms") })
    acceptAcmeTerms(w.ctx)
    w.disconnect()
    expect(refusalOf(() => w.orders.retry(app!))).toMatchObject({ status: 503 })
    w.connect(BY_NAME)
    expect(refusalOf(() => w.orders.retry(app!))).toMatchObject({ status: 503 })
    expect(w.acme.ordered(app!)).toHaveLength(1)
  })

  test("for an app under the shared certificate, that certificate is ordered, and asking twice orders it once", async () => {
    const w = await orderWorld()
    appsIn(w, 1)
    w.acme.refuses = "No TXT record"
    w.join()
    await w.pass(MINUTE)
    w.orders.retry(`app-0.${APPS}`)
    w.orders.retry(`app-0.${APPS}`)
    await w.pass(MINUTE)
    expect(w.acme.ordered(WILDCARD)).toHaveLength(2)
  })
})

describe("what System Admins hear about the Console's certificate", () => {
  test("the next cause is told as well, each of them once, until there is a certificate", async () => {
    const w = await orderWorld()
    w.acme.refuses = "Connection refused"
    w.join(BY_NAME)
    await w.pass(3 * HOUR)
    expect(w.alerts()).toEqual([expect.stringContaining("Connection refused")])
    w.acme.refusalType = "caa"
    w.acme.refuses = "CAA record prevents issuance"
    await w.pass(3 * HOUR)
    w.acme.refusalType = "unauthorized"
    await w.pass(3 * HOUR)
    expect(w.alerts()).toEqual([expect.stringContaining("Connection refused"), expect.stringContaining("CAA record prevents issuance")])
  })

  test("a renewal that keeps failing is told again a week before the certificate expires, and once it has", async () => {
    const w = await orderWorld()
    w.acme.validityMs = 24 * DAY
    w.join(BY_NAME)
    await w.pass(MINUTE)
    w.acme.refuses = "Connection refused"
    const told: number[] = []
    for (let day = 1; day <= 26; day++) {
      await w.pass(DAY)
      if (w.alerts().length > told.length) told.push(day)
    }
    expect(told).toEqual([16, 17, 24])
    expect(w.alerts()).toEqual([
      expect.stringContaining("The current one works until"),
      expect.stringContaining("The current one works until"),
      expect.stringContaining("the Console can't be opened through the Relay"),
    ])
  })
})

test("a problem with CAA records is stored as such, also when it is found while the name is checked, and no other way is tried", async () => {
  const w = await orderWorld()
  w.ctx.config.web.base_domain = null as never
  w.acme.refuses = "CAA record prevents issuance"
  w.acme.refusalType = "caa"
  w.join()
  await w.pass(MINUTE)
  expect(w.ctx.db.all("SELECT error FROM relay_acme_orders")).toEqual([{ error: "caa" }])
})

test("a relay that doesn't answer is told apart from an authority that doesn't", async () => {
  const w = await orderWorld()
  w.records.answers = () => Promise.reject(new RequestError("timeout", "The relay didn't answer in time."))
  w.join()
  await w.pass(MINUTE)
  expect(w.ctx.db.get("SELECT error FROM relay_acme_orders WHERE name = ?", WILDCARD)).toEqual({ error: "relay_timeout" })
})

test("a failure from a time when the clock was far ahead isn't shown any more once the clock is right", async () => {
  const w = await orderWorld()
  const now = Date.now()
  vi.setSystemTime(now + 3650 * DAY)
  w.acme.refuses = "Your clock is wrong"
  w.join(BY_NAME)
  await w.pass(MINUTE)
  expect(certificateView(w.ctx, CONSOLE).error).toBe("tls-alpn-01_failed")
  vi.setSystemTime(now)
  expect(certificateView(w.ctx, CONSOLE)).toMatchObject({ error: null, retryAt: null })
})

test("private keys are stored sealed only, and appear in no log, alert, request or message", async () => {
  const w = await orderWorld()
  appsIn(w, 1)
  w.join()
  await w.pass(MINUTE)
  w.acme.issuers = [await createFakeCa("Weak", "P-256", w.acme.root)]
  w.acme.onRequest = (path) =>
    path.startsWith("/certificate/") ? { status: 200, body: "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n" } : null
  await w.pass(61 * DAY)
  const sealed = w.ctx.db
    .all<{ key: Buffer }>(
      `SELECT encrypted_private_key AS key FROM relay_acme_accounts UNION ALL SELECT encrypted_private_key FROM relay_certificates
       UNION ALL SELECT encrypted_private_key FROM relay_acme_orders WHERE encrypted_private_key IS NOT NULL`,
    )
    .map(({ key }) => key)
  expect(sealed).toHaveLength(5)

  const { raw } = w.ctx.db
  raw.pragma("wal_checkpoint(TRUNCATE)")
  const stored = readFileSync(raw.name)
  const logged = (["log", "warn", "error"] as const).flatMap((method) => vi.mocked(console[method]).mock.calls)
  const told = Buffer.from(inspect([logged, w.alerts(), w.acme.bodies, w.records.asked], { depth: null, maxStringLength: null, maxArrayLength: null }))
  expect(logged.length).toBeGreaterThan(10)
  for (const key of sealed) {
    expect(stored.includes(key)).toBe(true)
    const opened = openKey(w.ctx, key)
    const secret = Buffer.from(opened.export({ format: "jwk" }).d!, "base64url")
    const pem = (opened.export({ format: "pem", type: "pkcs8" }) as string).split("\n")[2]!
    for (const form of [secret, secret.toString("base64url"), secret.toString("base64"), secret.toString("hex"), pem]) {
      expect(stored.includes(form)).toBe(false)
      expect(told.includes(form)).toBe(false)
    }
  }
})
