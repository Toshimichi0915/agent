import { X509Certificate } from "node:crypto"
import { once } from "node:events"
import { connect, type TLSSocket } from "node:tls"
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

import { createApp } from "../src/daemon/http/app.ts"
import { RelayClient } from "../src/daemon/relay/client.ts"
import type { Purpose } from "../src/daemon/relay/frames.ts"
import { createPassthrough } from "../src/daemon/relay/passthrough.ts"
import { acceptAcmeTerms } from "../src/daemon/relay/store.ts"
import { createWebProxy } from "../src/daemon/web/proxy.ts"
import { authorityFor, settle, stopAfterTest } from "./acme-helpers.ts"
import type { FakeConnection } from "./fake-relay.ts"
import { addWebSite, world } from "./helpers.ts"
import { advance, APPS, CONSOLE, relayWorld, until, useFakeTime } from "./relay-helpers.ts"
import { ask, issue, SSH, storeCertificate, visitorWorld, type Visited } from "./relay-visitors.ts"

const WILDCARD = `*.${APPS}`
const CHECK = `_acme-challenge.${APPS}`
const MINUTE = 60_000

beforeEach(() => {
  for (const method of ["log", "warn", "error"] as const) vi.spyOn(console, method).mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

const roundTrip = ({ socket }: FakeConnection) =>
  new Promise<void>((resolve) => {
    if (socket.readyState !== socket.OPEN) return resolve()
    const done = () => {
      socket.off("pong", done).off("close", done)
      resolve()
    }
    socket.on("pong", done).on("close", done).ping()
  })

async function joined() {
  const { ctx, relay } = await relayWorld()
  const people = world(ctx)
  addWebSite(ctx, people.teamWs, { subdomain: "blog" })
  const { acme, idle } = await authorityFor(ctx, relay)
  acceptAcmeTerms(ctx)
  useFakeTime()
  const clients: RelayClient[] = []
  const start = () => {
    const client = new RelayClient(ctx, createPassthrough(ctx, createApp(ctx).fetch, createWebProxy(ctx), null), () => {})
    ctx.runtime.relay = client
    clients.push(client)
    client.settingsChanged()
    return client
  }
  stopAfterTest(async () => {
    relay.answersGoaway = true
    relay.onRequest = (connection, request) => connection.answer(request)
    for (const client of clients) await client.stop()
  })
  const eventually = async (condition: () => unknown, what: string, stepMs = 250) => {
    for (let i = 0; i < 4000 && !condition(); i++) {
      await settle(idle)
      await Promise.all(relay.connections.map(roundTrip))
      await advance(stepMs)
    }
    if (!condition()) throw new Error(`${what} didn't happen`)
  }
  const pass = async (ms: number) => {
    const end = Date.now() + ms
    await eventually(() => Date.now() >= end, "the time", 5000)
  }
  const valid = () => ctx.db.all<{ name: string }>("SELECT name FROM relay_certificates ORDER BY name").map(({ name }) => name)
  const sent = (count = relay.connections.length) =>
    (relay.connections[count - 1]?.received ?? []).flatMap(({ type, body }) =>
      /^(ACME|GOAWAY|SYNC)/.test(type) ? [type === "GOAWAY" ? `GOAWAY ${body.code as string}` : type] : [],
    )
  const visit = async (purpose: Purpose, name: string) => {
    const socket = connect({ socket: relay.open({ purpose, name }), servername: name, ca: acme.root.cert })
    await once(socket, "secureConnect")
    const { subjectaltname } = socket.getPeerCertificate()
    socket.destroy()
    return subjectaltname
  }
  const published = async () => {
    acme.onRequest = (path) => (path.endsWith("/dns-01") ? "hang" : null)
    const client = start()
    await eventually(() => acme.hanging > 0, "the check")
    expect(relay.txt(CHECK)).toHaveLength(1)
    return client
  }
  return { ctx, relay, acme, start, eventually, pass, valid, sent, visit, published }
}

describe("through the tunnel", () => {
  test("a daemon that joins a relay gets its certificates, and visitors see them", async () => {
    const w = await joined()
    w.start()
    await w.eventually(() => w.valid().length === 2, "both certificates")
    expect(w.valid()).toEqual([WILDCARD, CONSOLE])
    expect(await w.visit("CONSOLE_HTTP", CONSOLE)).toBe(`DNS:${CONSOLE}`)
    expect(await w.visit("WEB_HTTP", `blog.${APPS}`)).toBe(`DNS:${WILDCARD}`)
    await w.pass(1000)
    expect(w.relay.txt(CHECK)).toEqual([])
    expect(w.sent().slice(0, 3)).toEqual(["SYNC_ROUTES", "ACME_DNS01_SET", "ACME_DNS01_CLEAR"])
    expect(w.acme.orders).toHaveLength(2)
  })

  test("the relay's propagation time passes before the authority looks for the record", async () => {
    const w = await joined()
    w.relay.propagatedHintMs = 40_000
    let set = 0
    let checked = 0
    w.relay.onRequest = (connection, request) => {
      if (request.type === "ACME_DNS01_SET") set = Date.now()
      connection.answer(request)
    }
    w.acme.onValidation = (order) => void (order.name === WILDCARD && (checked = Date.now()))
    w.start()
    await w.eventually(() => w.valid().length === 2, "both certificates")
    expect(checked - set).toBeGreaterThanOrEqual(40_000)
    expect(checked - set).toBeLessThan(45_000)
  })

  test("while an authority keeps failing, hortus respects the relay's limit on records", async () => {
    const w = await joined()
    const asked: { at: number; refused: boolean }[] = []
    w.acme.refuses = "Nope"
    w.relay.onRequest = (connection, request) => {
      const { reply } = connection
      vi.spyOn(connection, "reply").mockImplementationOnce((to, members) => {
        if (request.type === "ACME_DNS01_SET") asked.push({ at: Date.now(), refused: "error" in members })
        reply.call(connection, to, members)
      })
      connection.answer(request)
    }
    w.start()
    await w.pass(3 * 60 * MINUTE)
    expect(asked.filter(({ refused }) => refused).length).toBeGreaterThan(0)
    for (const [i, { at, refused }] of asked.entries()) {
      if (refused && asked[i + 1]) expect(asked[i + 1]!.at - at).toBeGreaterThanOrEqual(15 * MINUTE)
    }
  })

  test("a connection lost during an order leads to one new order later, on the next connection", async () => {
    const w = await joined()
    await w.published()
    w.relay.active!.socket.terminate()
    w.acme.onRequest = () => null
    await w.eventually(() => w.relay.connections.length === 2 && w.relay.active, "the next connection")
    await w.pass(MINUTE)
    const before = w.acme.ordered(WILDCARD).length
    await w.eventually(() => w.valid().includes(WILDCARD), "the certificate")
    expect(before).toBe(1)
    expect(w.acme.ordered(WILDCARD).length).toBeLessThanOrEqual(2)
  })

  test("a record left by a daemon that died is removed once the relay has accepted the routes again", async () => {
    const w = await joined()
    w.ctx.db.run("INSERT INTO relay_dns01_records (target, txt_value, created) VALUES ('web_base', ?, ?)", "o".repeat(43), new Date().toISOString())
    w.relay.publish(CHECK, "o".repeat(43))
    w.start()
    await w.eventually(() => !w.relay.txt(CHECK).includes("o".repeat(43)), "the removal")
    expect(w.sent()[0]).toBe("SYNC_ROUTES")
  })
})

describe("stopping", () => {
  test("a daemon that stops during an order removes its record before it says goodbye", async () => {
    const w = await joined()
    const client = await w.published()
    let stopped = false
    void client.stop().then(() => (stopped = true))
    await until(() => stopped)
    expect(w.relay.txt(CHECK)).toEqual([])
    expect(w.sent().slice(-2)).toEqual(["ACME_DNS01_CLEAR", "GOAWAY daemon_shutdown"])
    expect(w.ctx.db.all("SELECT 1 FROM relay_dns01_records")).toEqual([])
    expect(w.ctx.runtime.acmeOrders.size).toBe(0)
  })

  test("a relay that answers nothing doesn't hold up stopping for more than 4 seconds", async () => {
    const w = await joined()
    const client = await w.published()
    w.relay.onRequest = () => {}
    w.relay.answersGoaway = false
    let stopped = false
    const start = Date.now()
    void client.stop().then(() => (stopped = true))
    await w.eventually(() => stopped, "stopping")
    expect(Date.now() - start).toBeLessThanOrEqual(4_500)
    expect(w.sent().slice(-2)).toEqual(["ACME_DNS01_CLEAR", "GOAWAY daemon_shutdown"])
  })

  test("turning the relay off removes the record before leaving, and nothing is ordered afterwards", async () => {
    const w = await joined()
    const client = await w.published()
    w.ctx.config.relay.enabled = false
    client.settingsChanged()
    await w.eventually(() => w.relay.deletions === 1, "leaving")
    expect(w.sent().slice(-2)).toEqual(["ACME_DNS01_CLEAR", "GOAWAY instance_leaving"])
    const before = w.acme.orders.length
    w.acme.onRequest = () => null
    await w.pass(20 * MINUTE)
    expect(w.acme.orders).toHaveLength(before)
  })

  test("an answer to the routes that arrives while hortus is leaving starts no order", async () => {
    const w = await joined()
    let accept = () => {}
    w.relay.onRoutes = (connection, routes) => {
      accept = () => connection.apply(routes)
    }
    const value = "o".repeat(43)
    w.ctx.db.run("INSERT INTO relay_dns01_records (target, txt_value, created) VALUES ('web_base', ?, ?)", value, new Date().toISOString())
    w.relay.onRequest = () => {}
    const client = w.start()
    await w.eventually(() => w.sent().includes("SYNC_ROUTES"), "the routes")
    w.ctx.config.relay.enabled = false
    client.settingsChanged()
    await advance(500)
    accept()
    await w.eventually(() => w.relay.deletions === 1, "leaving")
    expect(w.sent()).toContain("ACME_DNS01_CLEAR")
    expect(w.acme.requests).toEqual([])
  })

  test("turning it on again while the record is being removed keeps the connection, and certificates are ordered again", async () => {
    const w = await joined()
    const client = await w.published()
    w.relay.onRequest = () => {}
    w.ctx.config.relay.enabled = false
    client.settingsChanged()
    await advance(500)
    w.ctx.config.relay.enabled = true
    client.settingsChanged()
    w.relay.onRequest = (connection, request) => connection.answer(request)
    w.acme.onRequest = () => null
    await w.eventually(() => w.valid().includes(WILDCARD), "the certificate")
    expect(w.relay.deletions).toBe(0)
    expect(w.relay.connections).toHaveLength(1)
  })
})

describe("the certificate a visitor gets", () => {
  const certificateOf = ({ socket }: Visited) => socket.getPeerCertificate().serialNumber
  const serialOf = (cert: string) => new X509Certificate(cert).serialNumber
  const resumable = (socket: TLSSocket) => once(socket, "session").then(([session]) => session as Buffer)

  test.each(["TLSv1.2", "TLSv1.3"] as const)("a visitor who comes back resumes the %s session", async (maxVersion) => {
    const w = await visitorWorld()
    const first = w.visit({ purpose: "CONSOLE_HTTP", name: CONSOLE, tls: { maxVersion } })
    const session = resumable(first.socket)
    await ask(first, { path: "/api/auth/me" })
    const second = w.visit({ purpose: "CONSOLE_HTTP", name: CONSOLE, tls: { maxVersion, session: await session } })
    expect(await second.outcome).toBe("secure")
    expect(second.socket.isSessionReused()).toBe(true)
  })

  test("a renewed certificate is used for the next visitor, and open connections go on", async () => {
    const w = await visitorWorld()
    const before = w.visit({ purpose: "CONSOLE_HTTP", name: CONSOLE })
    const { status } = await ask(before)
    const old = certificateOf(before)
    expect(old).toMatch(/^[0-9A-F]+$/)
    const renewed = await issue(CONSOLE)
    storeCertificate(w.ctx, CONSOLE, renewed)
    const after = w.visit({ purpose: "CONSOLE_HTTP", name: CONSOLE })
    await ask(after)
    expect(certificateOf(after)).toBe(serialOf(renewed.cert))
    expect((await ask(before)).status).toBe(status)
    expect(certificateOf(before)).toBe(old)
  })

  test("one from the authority in the settings is preferred, unless only another one is still valid", async () => {
    const w = await visitorWorld()
    const certificates = { configured: await issue(CONSOLE), other: await issue(CONSOLE) }
    const { acme } = w.ctx.config.relay
    storeCertificate(w.ctx, CONSOLE, certificates.configured)
    const configured = acme.directory_url
    acme.directory_url = "https://localhost:1/other"
    storeCertificate(w.ctx, CONSOLE, certificates.other)
    acme.directory_url = configured
    const seen = async () => {
      const visited = w.visit({ purpose: "CONSOLE_HTTP", name: CONSOLE })
      await visited.outcome
      return certificateOf(visited)
    }
    expect(await seen()).toBe(serialOf(certificates.configured.cert))
    w.ctx.db.run("UPDATE relay_certificates SET not_after = '2026-01-01T00:00:00Z' WHERE directory_url = ?", configured)
    expect(await seen()).toBe(serialOf(certificates.other.cert))
  })

  test("SSH needs TLS 1.3 although the Console's web pages don't", async () => {
    const w = await visitorWorld()
    const reach = (purpose: Purpose, tls: object) => w.visit({ purpose, name: CONSOLE, tls: { ...tls, maxVersion: "TLSv1.2" } }).outcome
    expect(await reach("CONSOLE_HTTP", {})).toBe("secure")
    expect(await reach("SSH_TLS", SSH)).not.toBe("secure")
    expect(await reach("CONSOLE_HTTP", {})).toBe("secure")
  })
})

describe("a visitor who comes while a certificate is being ordered", () => {
  async function ordering(name: string) {
    const w = await visitorWorld()
    addWebSite(w.ctx, w.teamWs, { subdomain: "blog" })
    w.ctx.db.run("DELETE FROM relay_certificates WHERE name = ?", name)
    const order = (): (() => void) => {
      let finish = () => {}
      const running = {
        directoryUrl: w.ctx.config.relay.acme.directory_url,
        cancel: new AbortController(),
        done: new Promise<void>((resolve) => (finish = resolve)),
      }
      w.ctx.runtime.acmeOrders.set(name, running)
      return () => {
        if (w.ctx.runtime.acmeOrders.get(name) === running) w.ctx.runtime.acmeOrders.delete(name)
        finish()
      }
    }
    const certificate = await issue(name)
    useFakeTime()
    return { ...w, order, certificate, store: () => storeCertificate(w.ctx, name, certificate) }
  }
  const pause = () => new Promise((resolve) => setImmediate(resolve)).then(() => new Promise((resolve) => setImmediate(resolve)))

  test.each<[Purpose, string, string]>([
    ["CONSOLE_HTTP", CONSOLE, CONSOLE],
    ["WEB_HTTP", `blog.${APPS}`, WILDCARD],
  ])("waits for it (%s)", async (purpose, name, ordered) => {
    const w = await ordering(ordered)
    const finish = w.order()
    const { outcome, socket } = w.visit({ purpose, name })
    await w.peer.sync()
    await advance(11_000)
    expect(socket.getPeerX509Certificate()).toBeUndefined()
    w.store()
    finish()
    expect(await outcome).toBe("secure")
  })

  test("is turned away after 12 seconds", async () => {
    const w = await ordering(CONSOLE)
    const finish = w.order()
    const { stream } = w.visit({ purpose: "CONSOLE_HTTP", name: CONSOLE })
    await w.peer.sync()
    await pause()
    await advance(11_900)
    await w.peer.sync()
    expect(stream.resetWith).toBeNull()
    await advance(200)
    await until(() => stream.resetWith)
    expect(stream.resetWith).toBe("ERR_LOCAL_UNAVAILABLE")
    finish()
  })

  test("is turned away at once when the order fails, and goes on waiting when another one follows", async () => {
    const w = await ordering(CONSOLE)
    const fail = w.order()
    const { stream } = w.visit({ purpose: "CONSOLE_HTTP", name: CONSOLE })
    await w.peer.sync()
    await advance(1000)
    const failAgain = w.order()
    fail()
    await w.peer.sync()
    await pause()
    await w.peer.sync()
    expect(stream.resetWith).toBeNull()
    failAgain()
    await until(() => stream.resetWith)
    expect(stream.resetWith).toBe("ERR_LOCAL_UNAVAILABLE")
  })

  test("doesn't wait while there is a valid certificate, or for a name that doesn't exist", async () => {
    const w = await ordering(CONSOLE)
    w.store()
    const finish = w.order()
    expect(await w.visit({ purpose: "CONSOLE_HTTP", name: CONSOLE }).outcome).toBe("secure")
    expect(await w.visit({ purpose: "WEB_HTTP", name: `nothing.${APPS}` }).outcome).not.toBe("secure")
    finish()
  })

  test("a new one is also waited for when the old one has expired", async () => {
    const w = await ordering(CONSOLE)
    storeCertificate(w.ctx, CONSOLE, await issue(CONSOLE))
    w.ctx.db.run("UPDATE relay_certificates SET not_after = '2026-01-01T00:00:00Z' WHERE name = ?", CONSOLE)
    const finish = w.order()
    const visited = w.visit({ purpose: "CONSOLE_HTTP", name: CONSOLE })
    await w.peer.sync()
    await advance(3000)
    w.store()
    finish()
    await visited.outcome
    expect(visited.socket.getPeerX509Certificate()!.serialNumber).toBe(new X509Certificate(w.certificate.cert).serialNumber)
  })
})
