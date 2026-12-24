import { afterEach, beforeEach, describe, expect, test, vi } from "vitest"

import type { Ctx } from "../src/daemon/context.ts"
import { reactionTo, RelayClient } from "../src/daemon/relay/client.ts"
import type { CloseCause, RelayConnection } from "../src/daemon/relay/connection.ts"
import { domainOf, siteRelay } from "../src/daemon/relay/domains.ts"
import {
  activeEnrollment,
  beginEnrollment,
  completeEnrollment,
  markJoined,
  newConnId,
  startLeaving,
  storedPolicy,
  wantPurge,
} from "../src/daemon/relay/store.ts"
import type { RelayStream } from "../src/daemon/relay/tunnel.ts"
import { checkSiteDomain, removeSiteDomain, resumeSiteDomain, setSiteDomain, setSiteEnabled } from "../src/daemon/web/sites.ts"
import type { FakeConnection, FakeRelay, Routes } from "./fake-relay.ts"
import { addWebSite, world as people } from "./helpers.ts"
import { advance, relayWorld, until, useFakeTime } from "./relay-helpers.ts"

const dials = vi.hoisted(() => ({ count: 0, failed: 0, open: 0 }))

vi.mock("../src/daemon/relay/dial.ts", async (importActual) => {
  const actual = await importActual<typeof import("../src/daemon/relay/dial.ts")>()
  return {
    ...actual,
    dialRelay: async (target: Parameters<typeof actual.dialRelay>[0]) => {
      dials.count++
      const socket = await actual.dialRelay(target).catch((error: Error) => {
        dials.failed++
        throw error
      })
      dials.open++
      return socket.on("close", () => dials.open--)
    },
  }
})

const MINUTE = 60_000
const REPORTS_APART = 1000
const worlds: { relay: FakeRelay; clients: RelayClient[] }[] = []

beforeEach(() => {
  Object.assign(dials, { count: 0, failed: 0, open: 0 })
  vi.spyOn(console, "log").mockImplementation(() => {})
  vi.spyOn(console, "warn").mockImplementation(() => {})
  vi.spyOn(Math, "random").mockReturnValue(1)
})

afterEach(async () => {
  for (const { relay, clients } of worlds.splice(0)) {
    relay.answersGoaway = true
    for (const client of clients) await client.stop()
    expect(relay.mostAttempts).toBeLessThanOrEqual(1)
  }
  vi.restoreAllMocks()
})

const roundTrip = (peer: FakeConnection) =>
  new Promise<void>((resolve) => {
    const done = () => {
      peer.socket.off("pong", done)
      peer.socket.off("close", done)
      resolve()
    }
    peer.socket.on("pong", done)
    peer.socket.on("close", done)
    peer.socket.ping()
  })

async function relayed() {
  const { ctx, relay } = await relayWorld()
  const w = people(ctx)
  for (const name of ["demo.hortus.me", "*.demo.hortus.app"]) {
    ctx.db.run(
      `INSERT INTO relay_certificates (name, directory_url, encrypted_private_key, chain, not_before, not_after)
       VALUES (?, ?, x'', '', '2025-01-01T00:00:00Z', '2099-01-01T00:00:00Z')`,
      name,
      ctx.config.relay.acme.directory_url,
    )
  }
  const clients: RelayClient[] = []
  useFakeTime()

  const settle = async () => {
    const open = () => relay.connections.filter(({ socket }) => socket.readyState === socket.OPEN)
    const progress = () => [dials.count, ...relay.connections.map(({ received, step }) => `${received.length} ${step}`)].join()
    for (let before = "", same = 0; same < 3;) {
      await until(() => relay.upgrades + dials.failed === dials.count && dials.open <= open().length, "an attempt to connect is stuck")
      await Promise.all(open().map(roundTrip))
      for (let i = 0; i < 4; i++) await new Promise((resolve) => setImmediate(resolve))
      same = progress() === before ? same + 1 : 1
      before = progress()
    }
  }
  const pass = async (ms: number) => {
    await settle()
    for (let left = ms; left > 0; left -= 5000) {
      await advance(Math.min(left, 5000))
      await settle()
    }
  }
  const connected = async (count: number) => {
    await until(() => relay.connections.length === count && relay.active === relay.connections[count - 1], `connection ${count} didn't become active`)
    await settle()
    return relay.connections[count - 1]!
  }
  const attempted = async (count: number) => {
    await until(() => relay.connections.length === count, `attempt ${count} didn't reach the relay`)
    return relay.connections[count - 1]!
  }
  const passedOn: RelayStream[] = []
  const toEdge: { stream: RelayStream; from: RelayConnection }[] = []
  const start = () => {
    const client = new RelayClient(
      ctx,
      (stream) => void passedOn.push(stream),
      (stream, from) => void toEdge.push({ stream, from }),
    )
    ctx.runtime.relay = client
    clients.push(client)
    client.settingsChanged()
    return client
  }
  const failed = async (count: number) => {
    expect(dials.count).toBe(count)
    await settle()
  }
  const nextAttempt = async () => {
    for (const { count } = dials; dials.count === count;) await advance(250)
  }
  const alerts = () => ctx.db.all<{ title: string; user_id: string }>("SELECT title, user_id FROM notifications WHERE event_type = 'relay_problem'")
  const change = async (sql: string, ...params: string[]) => {
    ctx.db.tx(() => ctx.db.run(sql, ...params))
    await settle()
  }
  const set = (members: Partial<Ctx["config"]["relay"]>) => {
    Object.assign(ctx.config.relay, members)
    clients.at(-1)!.settingsChanged()
  }
  const made = { ...w, ctx, relay, clients, passedOn, toEdge, settle, pass, connected, attempted, start, failed, nextAttempt, alerts, change, set }
  worlds.push(made)
  return made
}

const sent = (peer: FakeConnection) => peer.received.flatMap(({ type, body }) => (type === "SYNC_ROUTES" ? [body as unknown as Routes] : []))
const listed = (peer: FakeConnection) => sent(peer).map(({ web_sites }) => web_sites.map(({ subdomain }) => subdomain))
const HTTP = (status: string, headers = "") => `HTTP/1.1 ${status}\r\n${headers}Content-Length: 0\r\nConnection: close\r\n\r\n`

describe("how long to wait, and what to report", () => {
  const because = (cause: Record<string, unknown>) => ({ message: "", ...cause }) as CloseCause
  const random = (seconds: number, alert: string | null = null) => ({ random: true, seconds, alert })
  const fixed = (seconds: number, alert: string | null = null) => ({ random: false, seconds, alert })

  test.each([
    [{ kind: "lost" }, random(30)],
    [{ kind: "refused" }, random(30)],
    [{ kind: "silent" }, random(30)],
    [{ kind: "violation" }, random(30)],
    [{ kind: "unanswered" }, random(30)],
    [{ kind: "closed", code: "instance_leaving" }, random(30)],
    [{ kind: "goaway", code: "drained" }, random(30)],
    [{ kind: "goaway", code: "internal_error" }, random(30)],
    [{ kind: "goaway", code: "protocol_violation" }, random(30)],
    [{ kind: "clock" }, random(60)],
    [{ kind: "auth_error", code: "rate_limited", retryAfterS: null }, random(60)],
    [{ kind: "auth_error", code: "rate_limited", retryAfterS: 0 }, fixed(1)],
    [{ kind: "auth_error", code: "rate_limited", retryAfterS: 42 }, fixed(42)],
    [{ kind: "auth_error", code: "rate_limited", retryAfterS: 86_400 }, fixed(900)],
    [{ kind: "http_status", status: 404, retryAfterS: null }, random(30)],
    [{ kind: "http_status", status: 429, retryAfterS: 100 }, fixed(100)],
    [{ kind: "http_status", status: 503, retryAfterS: 100 }, fixed(30)],
    [{ kind: "http_status", status: 503, retryAfterS: 5 }, fixed(5)],
    [{ kind: "certificate" }, random(900, "once")],
    [{ kind: "auth_error", code: "invalid_signature", retryAfterS: 5 }, fixed(900, "once")],
    [{ kind: "auth_error", code: "unknown_instance", retryAfterS: null }, fixed(900, "once")],
    [{ kind: "auth_error", code: "instance_suspended", retryAfterS: null }, fixed(900, "once")],
    [{ kind: "auth_error", code: "protocol_unsupported", retryAfterS: null }, fixed(900, "once")],
    [{ kind: "wrong_protocol" }, fixed(900, "once")],
    [{ kind: "missing_capability" }, fixed(900, "once")],
    [{ kind: "config_mismatch" }, fixed(900, "once")],
    [{ kind: "goaway", code: "instance_revoked" }, fixed(900, "once")],
    [{ kind: "goaway", code: "instance_suspended" }, fixed(900, "once")],
  ])("%j: %j", (cause, reaction) => {
    expect(reactionTo(because(cause), false)).toEqual(reaction)
  })

  test("being superseded by another server is a reason to wait and report, by a connection of its own it isn't", () => {
    const cause = because({ kind: "goaway", code: "superseded", byConnId: "x" })
    expect(reactionTo(cause, false)).toEqual(fixed(900, "day"))
    expect(reactionTo(cause, true)).toEqual(random(30))
  })
})

describe("connecting", () => {
  test("the client connects with the capabilities the settings allow and sends its routes right away", async () => {
    const { ctx, teamWs, start, connected } = await relayed()
    addWebSite(ctx, teamWs, { subdomain: "blog" })
    const client = start()
    expect(client.current).toBeNull()
    const peer = await connected(1)
    expect(peer.hello).toMatchObject({ replacing_conn_id: null, capabilities: ["tls_alpn01", "dns01_wildcard", "l7_public_edge", "custom_domains"] })
    expect(peer.received.map(({ type }) => type)).toEqual(["HELLO", "SYNC_ROUTES"])
    expect(sent(peer)).toMatchObject([{ revision: 1, console: { host: "demo.hortus.me", ssh_enabled: true }, web_sites: [{ subdomain: "blog" }] }])
    expect(client.current!.connId).toBe(peer.hello!.conn_id)
    expect(dials.count).toBe(1)
  })

  test("requests for public sites go to the edge with the connection they came on, and every other stream is passed on", async () => {
    const { relay, start, connected, passedOn, toEdge } = await relayed()
    const client = start()
    await connected(1)
    const names = { CONSOLE_HTTP: "demo.hortus.me", WEB_HTTP: "blog.demo.hortus.app", ACME_TLS: "demo.hortus.me", SSH_TLS: "demo.hortus.me" } as const
    const streams = Object.entries(names).map(([purpose, name]) => relay.open({ purpose: purpose as keyof typeof names, name }))
    const publicSite = relay.open({ purpose: "WEB_PUBLIC_HTTP", name: "blog.demo.hortus.app" })
    await until(() => toEdge.length)
    expect(toEdge).toEqual([{ stream: expect.objectContaining({ prelude: publicSite.prelude }), from: client.current }])
    expect(passedOn.map(({ prelude }) => prelude)).toEqual(streams.map(({ prelude }) => prelude))
    expect([publicSite, ...streams].every(({ isOpen }) => isOpen)).toBe(true)
  })

  test.each([
    [{ prefer_dns01_wildcard: false }, {}, ["tls_alpn01", "l7_public_edge", "custom_domains"]],
    [{}, { l7_public_edge: false }, ["tls_alpn01", "dns01_wildcard"]],
  ])("%j and %j lead to offering %j", async (acme, settings, capabilities) => {
    const { ctx, start, connected } = await relayed()
    Object.assign(ctx.config.relay, settings)
    Object.assign(ctx.config.relay.acme, acme)
    start()
    expect((await connected(1)).hello!.capabilities).toEqual(capabilities)
  })

  test("nothing connects while the relay is off or the server isn't enrolled, and turning it on connects at once", async () => {
    const { ctx, start, connected, pass, set } = await relayed()
    ctx.config.relay.enabled = false
    start()
    await pass(20 * MINUTE)
    expect(dials.count).toBe(0)
    set({ enabled: true })
    await connected(1)
    expect(dials.count).toBe(1)
  })

  test("without an enrollment nothing connects, and the log says why", async () => {
    const { ctx, start, pass } = await relayed()
    ctx.db.run("DELETE FROM relay_enrollments")
    start()
    await pass(20 * MINUTE)
    expect(dials.count).toBe(0)
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("isn't enrolled"))
  })

  test("failed attempts follow each other after random delays whose limit doubles from 1 to 30 seconds", async () => {
    const { relay, start, failed } = await relayed()
    relay.onUpgrade = () => HTTP("500 Oops")
    start()
    await failed(1)
    let count = 1
    for (const seconds of [1, 2, 4, 8, 16, 30, 30]) {
      await advance(seconds * 1000 - 1)
      expect(dials.count).toBe(count)
      await advance(1)
      await failed(++count)
    }
    vi.mocked(Math.random).mockReturnValue(0.1)
    await advance(3000)
    expect(dials.count).toBe(count)
    await advance(27_000)
    await failed(++count)
    await advance(2999)
    expect(dials.count).toBe(count)
    await advance(1)
    expect(dials.count).toBe(count + 1)
  })

  test("the delays start over once a connection has proven itself, not when it opens", async () => {
    const { relay, start, failed, pass, connected } = await relayed()
    const refuse = () => HTTP("500 Oops")
    relay.onUpgrade = refuse
    start()
    await failed(1)
    for (const [i, seconds] of [1, 2, 4].entries()) {
      await advance(seconds * 1000)
      if (i < 2) await failed(i + 2)
      else relay.onUpgrade = null
    }
    const short = await connected(1)
    await pass(30_000)
    short.socket.terminate()
    await until(() => relay.active === null)
    await pass(7_999)
    expect(dials.count).toBe(4)
    await advance(1)
    expect(dials.count).toBe(5)
    const proven = await connected(2)
    await pass(80_000)
    proven.socket.terminate()
    await until(() => relay.active === null)
    await pass(999)
    expect(dials.count).toBe(5)
    await advance(1)
    expect(dials.count).toBe(6)
    await connected(3)
  })

  test("changed settings are tried at once, however long the wait would have been", async () => {
    const { relay, start, failed, set } = await relayed()
    relay.onHello = (peer) => peer.end("AUTH_ERROR", { code: "invalid_signature" })
    start()
    await failed(1)
    await advance(1000)
    set({ ssh_enabled: false })
    await failed(2)
    await advance(MINUTE)
    expect(dials.count).toBe(2)
  })

  test("a relay that asks for a pause gets exactly that", async () => {
    const { relay, start, failed } = await relayed()
    relay.onHello = (peer) => peer.end("AUTH_ERROR", { code: "rate_limited", retry_after_s: 42 })
    start()
    await failed(1)
    await advance(41_999)
    expect(dials.count).toBe(1)
    await advance(1)
    await failed(2)
  })
})

describe("telling the System Admins", () => {
  test("a rejected signature is reported once, with interception as a possible cause, and tried again every 15 minutes", async () => {
    const { ctx, relay, root, start, failed, alerts, connected, pass } = await relayed()
    relay.onHello = (peer) => peer.end("AUTH_ERROR", { code: "invalid_signature" })
    start()
    await failed(1)
    for (let count = 2; count < 5; count++) {
      await advance(15 * MINUTE - 1)
      expect(dials.count).toBe(count - 1)
      await advance(1)
      await failed(count)
    }
    expect(alerts()).toEqual([{ title: expect.stringMatching(/another key .* intercepts the connection/), user_id: root.id }])
    expect(ctx.db.get("SELECT workspace_id, console_url FROM notifications")).toEqual({
      workspace_id: null,
      console_url: "https://demo.hortus.me/settings/admin/relay",
    })

    relay.onHello = (peer, hello) => peer.authenticate(hello)
    await advance(15 * MINUTE)
    const peer = await connected(5)
    await pass(80_000)
    relay.onHello = (next) => next.end("AUTH_ERROR", { code: "invalid_signature" })
    peer.socket.terminate()
    await until(() => relay.active === null)
    await pass(1000)
    await failed(6)
    expect(alerts()).toHaveLength(2)
  })

  test("a report isn't repeated when the daemon restarts", async () => {
    const { relay, start, failed, alerts } = await relayed()
    relay.onHello = (peer) => peer.end("AUTH_ERROR", { code: "unknown_instance" })
    for (const count of [1, 2]) {
      const client = start()
      await failed(count)
      await client.stop()
    }
    expect(alerts()).toHaveLength(1)
  })

  test.each<[string, RegExp, (peer: FakeConnection) => void]>([
    ["protocol violations that hortus sees", /don't understand each other/, (peer) => peer.control("AUTH_OK", {})],
    ["protocol violations that the relay sees", /don't understand each other/, (peer) => peer.end("GOAWAY", { code: "protocol_violation" })],
    ["errors inside the relay", /problem of its own/, (peer) => peer.end("GOAWAY", { code: "internal_error" })],
  ])("three %s in a row are reported once, and refused attempts in between don't matter", async (_, words, fault) => {
    const { relay, start, failed, nextAttempt, alerts } = await relayed()
    relay.onHello = fault
    const refuseEvery = (n: number) => () => (relay.upgrades % n === 0 ? HTTP("500 Oops") : "")
    relay.onUpgrade = refuseEvery(2)
    start()
    for (let count = 1; count <= 9; count++) {
      await failed(count)
      expect(alerts()).toHaveLength(count < 5 ? 0 : 1)
      await nextAttempt()
    }
    expect(alerts()[0]!.title).toMatch(words)
    await until(() => relay.upgrades === 10)
  })

  test("an hour without a connection is reported once with the reason, and again only after a connection that has proven itself", async () => {
    const { ctx, relay, start, failed, connected, pass, alerts } = await relayed()
    const busy = () => HTTP("503 Busy", "Retry-After: 30\r\n")
    const noConnectionFor = async (minutes: number) => {
      for (let i = 0; i < 2 * minutes; i++) {
        const { count } = dials
        await advance(30_000)
        await failed(count + 1)
      }
    }
    relay.onUpgrade = busy
    const client = start()
    await failed(1)
    await noConnectionFor(59.5)
    expect(alerts()).toEqual([])
    await noConnectionFor(0.5)
    expect(alerts()).toEqual([
      { title: expect.stringMatching(/^hortus hasn't been connected to the Relay for an hour, .*HTTP 503/), user_id: expect.any(String) },
    ])
    await noConnectionFor(61)
    await client.stop()
    start()
    await failed(dials.count)
    await noConnectionFor(61)
    expect(alerts()).toHaveLength(1)

    relay.onUpgrade = null
    await advance(30_000)
    const peer = await connected(1)
    await pass(80_000)
    expect(ctx.db.all("SELECT key FROM relay_alerts")).toEqual([])
    relay.onUpgrade = busy
    peer.socket.terminate()
    await peer.closed
    await pass(1000)
    await noConnectionFor(60)
    expect(alerts()).toHaveLength(2)
  })

  test("an hour with a connection in it, or with relay use turned off in between, isn't reported", async () => {
    const { relay, start, failed, set, connected, alerts } = await relayed()
    const busy = () => HTTP("429 Busy", "Retry-After: 900\r\n")
    relay.onUpgrade = busy
    start()
    await failed(1)
    await advance(50 * MINUTE)
    relay.onUpgrade = null
    set({})
    const peer = await connected(1)
    relay.onUpgrade = busy
    peer.socket.terminate()
    await peer.closed
    await advance(50 * MINUTE)
    set({ enabled: false })
    set({ enabled: true })
    await advance(50 * MINUTE)
    expect(alerts()).toEqual([])
    await advance(10 * MINUTE)
    expect(alerts()).toHaveLength(1)
  })

  test("a 4xx answer to three attempts in a row is reported with its likely causes, but 429 isn't", async () => {
    const { relay, start, failed, nextAttempt, alerts } = await relayed()
    relay.onUpgrade = () => HTTP(relay.upgrades <= 4 ? "429 Slow down" : relay.upgrades === 6 ? "500 Oops" : "404 Not Found")
    start()
    for (let count = 1; count <= 10; count++) {
      await failed(count)
      expect(alerts()).toHaveLength(count < 9 ? 0 : 1)
      await nextAttempt()
    }
    expect(alerts()[0]!.title).toMatch(/HTTP 404.*address of a hortus Relay.*WebSocket/)
    await until(() => relay.upgrades === 11)
  })
})

describe("replacing a connection", () => {
  async function running() {
    const world = await relayed()
    const client = world.start()
    const first = await world.connected(1)
    return { ...world, client, first }
  }
  const PROVEN = 80_000

  test("a DRAIN on a proven connection is followed at once by a handover that names the connection it replaces", async () => {
    const { relay, client, first, pass, settle, connected } = await running()
    await pass(PROVEN)
    first.drain()
    await settle()
    expect(dials.count).toBe(2)
    const second = await connected(2)
    expect(second.hello!.replacing_conn_id).toBe(first.hello!.conn_id)
    expect(sent(second)).toHaveLength(1)
    expect(sent(first)).toHaveLength(1)
    expect(client.current!.connId).toBe(second.hello!.conn_id)
    expect(first).toMatchObject({ isDraining: true, step: "open" })
    await pass(149_000)
    expect(first.step).toBe("open")
    await pass(5_000)
    expect(first.goaway).toBeNull()
    expect(await first.closed).toBe(1000)
    await pass(5 * MINUTE)
    expect(dials.count).toBe(2)
    expect(relay.active).toBe(second)
  })

  test("a person can have a working connection replaced at once, without cutting visitors off, but only three times in a few minutes", async () => {
    const { client, first, pass, connected } = await running()
    client.reconnect()
    const second = await connected(2)
    expect(second.hello!.replacing_conn_id).toBe(first.hello!.conn_id)
    expect(client.current!.connId).toBe(second.hello!.conn_id)
    expect(first).toMatchObject({ isDraining: true, step: "open" })
    client.reconnect()
    await connected(3)
    client.reconnect()
    const fourth = await connected(4)
    expect(() => client.reconnect()).toThrow("Try again in a few minutes.")
    await pass(5 * MINUTE)
    expect(await first.closed).toBe(1000)
    expect(dials.count).toBe(4)
    client.reconnect()
    expect((await connected(5)).hello!.replacing_conn_id).toBe(fourth.hello!.conn_id)
  })

  test("a DRAIN on a connection that isn't proven is followed after a delay, which further ones don't put off", async () => {
    const { first, pass, settle, connected } = await running()
    first.drain()
    for (let i = 0; i < 3; i++) {
      await pass(300)
      first.drain(90)
    }
    await settle()
    expect(dials.count).toBe(1)
    await advance(100)
    expect(dials.count).toBe(2)
    expect((await connected(2)).hello!.replacing_conn_id).toBe(first.hello!.conn_id)
  })

  test("when a handover fails, the connection stays in use and the next attempt waits; a repeated DRAIN doesn't hurry it", async () => {
    const { relay, client, first, pass, settle, failed, connected } = await running()
    await pass(PROVEN)
    relay.onUpgrade = () => HTTP("503 Busy", "Retry-After: 20\r\n")
    first.drain()
    await settle()
    await failed(2)
    expect(client.current!.connId).toBe(first.hello!.conn_id)
    first.drain()
    await pass(19_000)
    expect(dials.count).toBe(2)
    relay.onUpgrade = null
    await pass(1000)
    expect(dials.count).toBe(3)
    expect((await connected(2)).hello!.replacing_conn_id).toBe(first.hello!.conn_id)
  })

  test("a DRAIN that arrives during a handover counts when the handover fails", async () => {
    const { relay, set, first, settle, pass, connected } = await running()
    let refuse!: () => void
    relay.onHello = (peer) => (refuse = () => peer.end("AUTH_ERROR", { code: "rate_limited", retry_after_s: 7 }))
    set({ l7_public_edge: false })
    await until(() => refuse)
    set({ l7_public_edge: true })
    first.drain()
    await settle()
    expect(dials.count).toBe(2)
    relay.onHello = (peer, hello) => peer.authenticate(hello)
    refuse()
    await relay.connections[1]!.closed
    await pass(6_900)
    expect(dials.count).toBe(2)
    await pass(100)
    expect(dials.count).toBe(3)
    await connected(3)
  })

  test("when the new connection fails, the old one is used again with a full list of routes, and one the relay had drained is replaced again", async () => {
    const { relay, client, first, pass, settle, connected } = await running()
    await pass(PROVEN)
    first.drain()
    await settle()
    const second = await connected(2)
    second.socket.terminate()
    await until(() => relay.active === first && sent(first).length === 2)
    await settle()
    expect(client.current!.connId).toBe(first.hello!.conn_id)
    expect(sent(first)[1]!.revision).toBeGreaterThan(sent(second)[0]!.revision)
    expect(client.problem).toBeNull()
    expect(dials.count).toBe(2)
    await pass(1000)
    expect(dials.count).toBe(3)
    const third = await connected(3)
    expect(third.hello!.replacing_conn_id).toBe(first.hello!.conn_id)
  })

  test("a connection that was replaced for other reasons isn't replaced again when it is needed again", async () => {
    const { relay, client, first, pass, set, connected, settle } = await running()
    set({ l7_public_edge: false })
    const second = await connected(2)
    set({ l7_public_edge: true })
    const third = await connected(3)
    expect(second.hello!.replacing_conn_id).toBe(first.hello!.conn_id)
    third.socket.terminate()
    await until(() => relay.active === first && sent(first).length === 2)
    await settle()
    expect(client.current!.connId).toBe(first.hello!.conn_id)
    await pass(MINUTE)
    expect(dials.count).toBe(3)
  })

  test("losing a connection that is no longer current, or the relay closing it, changes nothing", async () => {
    const { relay, client, first, pass, settle, connected } = await running()
    await pass(PROVEN)
    first.drain()
    await settle()
    const second = await connected(2)
    first.socket.terminate()
    await pass(MINUTE)
    expect(dials.count).toBe(2)
    expect(relay.active).toBe(second)
    expect(client.problem).toBeNull()
  })

  test("when the only connection is lost, the new one replaces none and gets a higher revision", async () => {
    const { first, pass, connected } = await running()
    first.socket.terminate()
    await first.closed
    await pass(1000)
    const second = await connected(2)
    expect(second.hello!.replacing_conn_id).toBeNull()
    expect(sent(second)[0]!.revision).toBe(2)
  })

  test("a connection lost during a handover waits for that handover, and is replaced again only if it fails", async () => {
    const { relay, set, first, pass, connected } = await running()
    const held: (() => void)[] = []
    relay.onHello = (peer, hello) => void held.push(() => peer.authenticate(hello))
    set({ l7_public_edge: false })
    await until(() => held.length === 1)
    first.socket.terminate()
    await first.closed
    await pass(5000)
    expect(dials.count).toBe(2)
    held[0]!()
    const second = await connected(2)
    expect(second.hello!.replacing_conn_id).toBe(first.hello!.conn_id)

    set({ l7_public_edge: true })
    await until(() => held.length === 2)
    second.socket.terminate()
    await second.closed
    relay.connections[2]!.end("AUTH_ERROR", { code: "rate_limited", retry_after_s: 3 })
    await relay.connections[2]!.closed
    await pass(2900)
    expect(dials.count).toBe(3)
    await pass(100)
    expect(dials.count).toBe(4)
    await until(() => held.length === 3)
    expect(relay.connections[3]!.hello!.replacing_conn_id).toBeNull()
  })

  test("changed capabilities are handed over until a connection was opened with them, also when they change during the dial", async () => {
    const { ctx, relay, set, client, first, failed, pass, settle, connected } = await running()
    relay.onUpgrade = () => HTTP("500 Oops")
    set({ l7_public_edge: false })
    await failed(2)
    await advance(1000)
    await failed(3)
    let finish!: () => void
    relay.onUpgrade = null
    relay.onHello = (peer, hello) => (finish = () => peer.authenticate(hello))
    await advance(2000)
    await until(() => finish)
    set({ l7_public_edge: true, acme: { ...ctx.config.relay.acme, prefer_dns01_wildcard: false } })
    expect(dials.count).toBe(4)
    relay.onHello = (peer, hello) => peer.authenticate(hello)
    finish()
    const second = await connected(2)
    expect(second.hello).toMatchObject({ replacing_conn_id: first.hello!.conn_id, capabilities: ["tls_alpn01", "dns01_wildcard"] })
    await settle()
    expect(dials.count).toBe(4)
    await pass(4000)
    expect(dials.count).toBe(5)
    const third = await connected(3)
    expect(third.hello).toMatchObject({ replacing_conn_id: second.hello!.conn_id, capabilities: ["tls_alpn01", "l7_public_edge", "custom_domains"] })
    expect([...client.current!.capabilities]).toEqual(["tls_alpn01", "l7_public_edge", "custom_domains"])
    await pass(MINUTE)
    expect(dials.count).toBe(5)
  })

  describe("with only a connection with other capabilities left", () => {
    async function mismatched() {
      const world = await running()
      const site = addWebSite(world.ctx, world.teamWs, { subdomain: "blog", visibility: "public" })
      await world.pass(100)
      const { first, relay } = world
      relay.capabilities = ["tls_alpn01"]
      first.drain()
      await world.pass(1000)
      const second = await world.connected(2)
      expect(second.hello!.replacing_conn_id).toBe(first.hello!.conn_id)
      relay.onUpgrade = () => HTTP("503 Busy", "Retry-After: 30\r\n")
      second.socket.terminate()
      await second.closed
      await world.settle()
      return { ...world, site, second }
    }

    test("it isn't used again, but the next connection names it instead of superseding it", async () => {
      const { relay, client, first, pass, failed, connected } = await mismatched()
      expect(client.current).toBeNull()
      await pass(2000)
      await failed(3)
      expect(sent(first)).toHaveLength(2)
      relay.onUpgrade = null
      await pass(30_000)
      const next = await connected(3)
      expect(next.hello!.replacing_conn_id).toBe(first.hello!.conn_id)
      expect(first.step).toBe("open")
    })

    test("a change that removes exposure is sent on it at once, and it is replaced again", async () => {
      const { relay, client, first, site, pass, failed, change, connected, ctx, teamWs } = await mismatched()
      addWebSite(ctx, teamWs, { subdomain: "more" })
      await pass(100)
      expect(sent(first)).toHaveLength(2)
      await change("UPDATE workspace_web_sites SET visibility = 'private' WHERE id = ?", site)
      expect(sent(first).at(-1)).toMatchObject({ web_sites: [{ subdomain: "blog", visibility: "private" }, { subdomain: "more" }] })
      expect(client.current!.connId).toBe(first.hello!.conn_id)
      await pass(2000)
      await failed(3)
      relay.onUpgrade = null
      await pass(30_000)
      const next = await connected(3)
      expect(next.hello!.replacing_conn_id).toBe(first.hello!.conn_id)
      await pass(MINUTE)
      expect(dials.count).toBe(4)
    })

    test("a connection used again for a removal is replaced even if its capabilities are the right ones, but only once", async () => {
      const world = await running()
      const { relay, client, first, set, pass, settle, change, failed, connected } = world
      const site = addWebSite(world.ctx, world.teamWs, { subdomain: "blog", visibility: "public" })
      await pass(100)
      set({ l7_public_edge: false })
      const second = await connected(2)
      relay.onUpgrade = () => HTTP("503 Busy", "Retry-After: 30\r\n")
      set({ l7_public_edge: true })
      await failed(3)
      second.socket.terminate()
      await second.closed
      await settle()
      expect(client.current).toBeNull()
      await change("UPDATE workspace_web_sites SET visibility = 'private' WHERE id = ?", site)
      expect(client.current!.connId).toBe(first.hello!.conn_id)
      relay.onUpgrade = null
      await pass(2000)
      const third = await connected(3)
      expect(third.hello!.replacing_conn_id).toBe(first.hello!.conn_id)
      const { count } = dials
      third.socket.terminate()
      await third.closed
      await pass(MINUTE)
      expect(client.current!.connId).toBe(first.hello!.conn_id)
      expect(dials.count).toBe(count)
    })

    test("a removal that the lost connection may not have passed on is sent on it too", async () => {
      const world = await running()
      const { ctx, teamWs, relay, first, pass, change } = world
      addWebSite(ctx, teamWs, { subdomain: "blog" })
      await pass(100)
      relay.capabilities = ["tls_alpn01"]
      first.drain()
      await pass(1000)
      const second = await world.connected(2)
      relay.onRoutes = () => {}
      relay.onUpgrade = () => HTTP("500 Oops")
      await change("UPDATE workspace_web_sites SET enabled = 0")
      expect(listed(second)).toEqual([["blog"], []])
      second.socket.terminate()
      await until(() => sent(first).length === 3)
      expect(listed(first).at(-1)).toEqual([])
    })
  })

  test("a handover while a reply is awaited sends everything on the new connection, and the late reply on the old one is ignored", async () => {
    const { ctx, relay, teamWs, client, first, pass, settle, connected } = await running()
    const late: Routes[] = []
    relay.onRoutes = (peer, routes) => void (peer === first ? late.push(routes) : peer.apply(routes))
    const site = addWebSite(ctx, teamWs, { subdomain: "blog" })
    await pass(50)
    expect(late).toHaveLength(1)
    addWebSite(ctx, teamWs, { subdomain: "shop", created: new Date(Date.now() + 1).toISOString() })
    first.drain()
    await pass(1000)
    const second = await connected(2)
    expect(listed(second)).toEqual([["blog", "shop"]])
    await pass(100_000)
    const rejected = [{ site_id: site, subdomain: "blog", reason: "quota_exceeded" }]
    first.control("SYNC_ROUTES_ACK", { ...relay.policy, revision: late[0]!.revision, console_accepted: true, ssh_accepted: true, accepted: [], rejected })
    await settle()
    expect(ctx.db.get("SELECT enabled FROM workspace_web_sites WHERE id = ?", site)).toEqual({ enabled: 1 })
    expect([first.goaway, client.current!.connId]).toEqual([null, second.hello!.conn_id])
  })

  test("a DRAIN on a connection that is no longer current doesn't hurry the replacement of the current one", async () => {
    const { relay, first, set, pass, settle, connected } = await running()
    await pass(PROVEN)
    set({ l7_public_edge: false })
    const second = await connected(2)
    relay.closesUnused = false
    second.drain()
    await settle()
    first.drain()
    await settle()
    expect(dials.count).toBe(2)
    await pass(1000)
    expect(dials.count).toBe(3)
  })

  test("a connection that proves itself doesn't shorten the delays after attempts that came after it", async () => {
    const { relay, set, first, pass, failed, nextAttempt } = await running()
    relay.onUpgrade = () => HTTP("404 Not Found")
    set({ l7_public_edge: false })
    await pass(PROVEN)
    const { count } = dials
    await nextAttempt()
    await failed(count + 1)
    await advance(29_000)
    expect(dials.count).toBe(count + 1)
    expect(first.step).toBe("open")
  })

  test("a connection that proves itself doesn't end a problem that was reported after it opened", async () => {
    const { relay, set, pass, alerts } = await running()
    relay.onHello = (peer) => peer.end("AUTH_ERROR", { code: "invalid_signature" })
    set({ l7_public_edge: false })
    await pass(31 * MINUTE)
    expect(dials.count).toBe(4)
    expect(alerts()).toHaveLength(1)
  })

  test("losing the connection in use ends a long wait for a better one", async () => {
    const { relay, set, first, failed, pass, connected } = await running()
    relay.onHello = (peer) => peer.end("AUTH_ERROR", { code: "invalid_signature" })
    set({ l7_public_edge: false })
    await failed(2)
    relay.onHello = (peer, hello) => peer.authenticate(hello)
    await pass(10_000)
    expect(dials.count).toBe(2)
    first.socket.terminate()
    await first.closed
    await pass(1000)
    await connected(3)
  })

  test("when two connections are lost together, one new connection follows after a delay", async () => {
    const { relay, first, pass, settle, connected } = await running()
    await pass(PROVEN)
    first.drain()
    await settle()
    const second = await connected(2)
    first.socket.terminate()
    second.socket.terminate()
    await Promise.all([first.closed, second.closed])
    await pass(999)
    expect(dials.count).toBe(2)
    await pass(1001)
    expect((await connected(3)).hello!.replacing_conn_id).toBeNull()
    await pass(MINUTE)
    expect(dials.count).toBe(3)
    expect(relay.mostAttempts).toBe(1)
  })

  test("a replaced connection that the relay leaves open is closed 60 seconds after its drain deadline", async () => {
    const { relay, first, pass, settle, connected } = await running()
    relay.closesUnused = false
    await pass(PROVEN)
    const held: (() => void)[] = []
    relay.onRoutes = (peer, routes) => void held.push(() => peer.apply(routes))
    first.drain(300)
    await settle()
    await until(() => held.length === 1)
    await pass(40_000)
    held[0]!()
    const second = await connected(2)
    await pass(310_000)
    expect(first.step).toBe("open")
    await pass(15_000)
    expect(first.goaway).toBe("drained")
    expect(second.step).toBe("open")
    expect(dials.count).toBe(2)
  })

  test("a stream that the relay opens on a replaced connection keeps it for 150 more seconds", async () => {
    const { relay, first, pass, settle, connected } = await running()
    relay.closesUnused = false
    await pass(PROVEN)
    first.drain()
    await settle()
    await connected(2)
    await pass(200_000)
    first.open({ purpose: "CONSOLE_HTTP", name: "demo.hortus.me" })
    await pass(205_000)
    expect(first.step).toBe("open")
    await pass(10_000)
    expect(first.goaway).toBe("drained")
  })

  test("until the new connection's routes are confirmed, the old one is kept however long that takes", async () => {
    const { relay, client, first, pass, settle } = await running()
    Object.assign(relay, { closesUnused: false, answersHeartbeats: false, onRoutes: () => {} })
    first.drain(1)
    await pass(1000)
    await until(() => relay.connections[1]?.received.length === 2)
    const second = relay.connections[1]!
    await pass(290_000)
    expect([first.step, second.step]).toEqual(["open", "open"])
    await pass(10_000)
    expect(second.goaway).toBe("drained")
    await settle()
    expect(client.current!.connId).toBe(first.hello!.conn_id)
  })
})

describe("keeping the relay's routes up to date", () => {
  async function running() {
    const world = await relayed()
    const { ctx, teamWs } = world
    const site = addWebSite(ctx, teamWs, { subdomain: "blog", visibility: "public" })
    const client = world.start()
    const peer = await world.connected(1)
    await world.pass(REPORTS_APART)
    let added = 0
    const add = async (subdomain: string) => {
      addWebSite(ctx, teamWs, { subdomain, created: new Date(Date.now() + ++added).toISOString() })
      await world.settle()
    }
    const hide = () => world.change("UPDATE workspace_web_sites SET visibility = 'private' WHERE id = ?", site)
    return { ...world, site, client, peer, add, hide }
  }

  test("changes are collected for 50 milliseconds, and a change that takes itself back sends nothing", async () => {
    const { ctx, peer, add, change, settle } = await running()
    await add("one")
    await advance(30)
    await add("two")
    await advance(19)
    await settle()
    expect(sent(peer)).toHaveLength(1)
    await advance(1)
    await settle()
    expect(listed(peer)).toEqual([["blog"], ["blog", "one", "two"]])
    await change("UPDATE workspace_web_sites SET cache_mode = 'bypass' WHERE subdomain = 'blog'")
    await change("UPDATE workspace_web_sites SET cache_mode = 'static_assets' WHERE subdomain = 'blog'")
    await change("UPDATE workspace_web_sites SET command = 'other'")
    await advance(1000)
    await settle()
    expect(sent(peer)).toHaveLength(2)
    expect(storedPolicy(ctx)).toMatchObject({ plan: "oss" })
  })

  test("a change that removes exposure is sent at once", async () => {
    const { ctx, peer, hide, change, set, settle, alice } = await running()
    await hide()
    expect(sent(peer).at(-1)!.web_sites).toMatchObject([{ visibility: "private" }])
    await change("UPDATE workspace_web_sites SET subdomain = 'moved'")
    set({ ssh_enabled: false })
    await settle()
    expect(sent(peer).at(-1)).toMatchObject({ console: { ssh_enabled: false }, web_sites: [{ subdomain: "moved" }] })
    ctx.config.web.base_domain = "demo.hortus.app"
    await change("UPDATE users SET disabled = 1 WHERE id = ?", alice.id)
    expect(listed(peer)).toEqual([["blog"], ["blog"], ["moved"], ["moved"], []])
  })

  test("while a reply is awaited changes wait for it, then go out together at once", async () => {
    const { relay, peer, add, settle } = await running()
    const held: Routes[] = []
    relay.onRoutes = (_, routes) => void held.push(routes)
    await add("one")
    await advance(50)
    await settle()
    await add("two")
    await add("three")
    await advance(10_000)
    await settle()
    expect(sent(peer)).toHaveLength(2)
    peer.apply(held[0]!)
    await settle()
    expect(listed(peer).at(-1)).toEqual(["blog", "one", "two", "three"])
    expect(sent(peer)).toHaveLength(3)
  })

  test("a change that removes exposure doesn't wait for a reply, and the reply to the older list is ignored", async () => {
    const { ctx, relay, peer, add, hide, settle, pass, site } = await running()
    const held: Routes[] = []
    relay.onRoutes = (_, routes) => void held.push(routes)
    await add("one")
    await advance(50)
    await settle()
    await hide()
    expect(sent(peer)).toHaveLength(3)
    const ack = { ...relay.policy, revision: held[0]!.revision, console_accepted: true, ssh_accepted: true, accepted: [] }
    const rejected = held[0]!.web_sites.map(({ site_id, subdomain }) => ({ site_id, subdomain, reason: "quota_exceeded" }))
    peer.control("SYNC_ROUTES_ACK", { ...ack, rejected })
    await settle()
    expect(ctx.db.get("SELECT enabled FROM workspace_web_sites WHERE id = ?", site)).toEqual({ enabled: 1 })
    await add("two")
    expect(sent(peer)).toHaveLength(3)
    peer.apply(held[1]!)
    await settle()
    expect(listed(peer).at(-1)).toEqual(["blog", "one", "two"])
    peer.apply(held[2]!)
    await pass(MINUTE)
    expect(sent(peer)).toHaveLength(4)
  })

  test("a list that is never confirmed ends the connection, and the next one gets a full list", async () => {
    const { relay, peer, add, pass, connected } = await running()
    relay.onRoutes = () => {}
    await add("one")
    await pass(45_000)
    expect(peer.goaway).toBe("drained")
    relay.onRoutes = (from, routes) => from.apply(routes)
    await pass(1000)
    const next = await connected(2)
    expect(listed(next)).toEqual([["blog", "one"]])
  })

  test("a new policy is stored and answered with the routes once more, after the reply that is due", async () => {
    const { ctx, relay, peer, add, settle, pass } = await running()
    relay.changePolicy({ max_web_sites: 5 })
    await settle()
    expect(storedPolicy(ctx)).toMatchObject({ max_web_sites: 5 })
    expect(sent(peer)).toHaveLength(2)
    await pass(2 * REPORTS_APART)
    const held: Routes[] = []
    relay.onRoutes = (_, routes) => void held.push(routes)
    await add("one")
    await advance(50)
    await settle()
    relay.changePolicy({ max_web_sites: 6 })
    await settle()
    expect(sent(peer)).toHaveLength(3)
    peer.apply(held[0]!)
    await settle()
    expect(listed(peer)).toEqual([["blog"], ["blog"], ["blog", "one"], ["blog", "one"]])
  })

  test("a relay that keeps changing its limits is followed once a second, and the last ones count", async () => {
    const { ctx, relay, peer, settle } = await running()
    const used = new Set<number>()
    for (let max = 1; max <= 45; max++) {
      relay.changePolicy({ max_web_sites: max })
      await settle()
      used.add(storedPolicy(ctx).max_web_sites!)
      await advance(50)
    }
    await advance(1000)
    await settle()
    expect([...used, storedPolicy(ctx).max_web_sites]).toEqual([1, 20, 40, 45])
    expect(sent(peer)).toHaveLength(5)
  })

  test("limits that come with a reply aren't replaced by older ones that were still waiting", async () => {
    const { ctx, peer, relay, settle } = await running()
    const limits = (max: number) => ({ plan: "oss", max_web_sites: max, allow_public_sites: true })
    peer.control("PLAN_UPDATE", limits(1))
    peer.control("PLAN_UPDATE", limits(2))
    relay.policy.max_web_sites = 3
    await settle()
    relay.onRoutes = () => {}
    await advance(1000)
    await settle()
    expect(storedPolicy(ctx)).toMatchObject({ max_web_sites: 3 })
  })

  test("of a policy that was still waiting, a reply replaces only the limits that it carries itself", async () => {
    const { ctx, relay, peer, pass, settle } = await running()
    const first = { ...relay.policy, max_web_sites: 1, upgrade_url: "https://hortus.test/first" }
    const second = { ...first, max_web_sites: 2, upgrade_url: "https://hortus.test/second", grace_until: "2099-01-01T00:00:00Z" }
    const blocked = { blocked_sni: [{ subdomain: "blog", reason: "abuse" }], blocked_domains: [{ domain: "mybrand.net", reason: "abuse" }] }
    const targets = { edge_dns_targets: { cname_target: "edge.example.dev", ipv4: ["93.184.216.34"] } }
    peer.control("PLAN_UPDATE", first)
    peer.control("PLAN_UPDATE", { ...second, ...blocked, ...targets })
    relay.policy.max_web_sites = 3
    await settle()
    expect(storedPolicy(ctx)).toMatchObject({ max_web_sites: 3, upgrade_url: "https://hortus.test/first", grace_until: null })
    const before = sent(peer).length
    await pass(REPORTS_APART)
    expect(storedPolicy(ctx)).toMatchObject({ max_web_sites: 3, upgrade_url: second.upgrade_url, grace_until: second.grace_until, ...blocked })
    expect(storedPolicy(ctx).edge_dns_targets).toMatchObject(targets.edge_dns_targets)
    expect(sent(peer).length).toBe(before + 1)
  })

  test("a policy that was waiting when its connection ended doesn't replace the one of the next connection", async () => {
    const { ctx, relay, peer, pass, connected } = await running()
    peer.control("PLAN_UPDATE", { ...relay.policy, plan: "free" })
    peer.control("PLAN_UPDATE", { ...relay.policy, plan: "paid" })
    await peer.sync()
    peer.socket.terminate()
    await pass(5000)
    await connected(2)
    expect(storedPolicy(ctx)).toMatchObject({ plan: "oss" })
  })

  test("an app over the relay's limit is turned off and left out, and stays off when the limit goes up", async () => {
    const { ctx, relay, peer, add, settle, pass } = await running()
    await add("one")
    await pass(50)
    await pass(REPORTS_APART)
    relay.changePolicy({ max_web_sites: 1 })
    await settle()
    expect(ctx.db.all("SELECT subdomain, enabled, last_error FROM workspace_web_sites ORDER BY created, id")).toEqual([
      { subdomain: "blog", enabled: 1, last_error: null },
      { subdomain: "one", enabled: 0, last_error: "relay_quota_exceeded" },
    ])
    expect(listed(peer).slice(-2)).toEqual([["blog", "one"], ["blog"]])
    relay.changePolicy({ max_web_sites: 0 })
    await pass(MINUTE)
    expect(listed(peer).at(-1)).toEqual(["blog"])
  })

  test("a reply that doesn't name each site once ends the connection", async () => {
    const { relay, peer, add } = await running()
    relay.onRoutes = (_, { revision }) => {
      peer.control("SYNC_ROUTES_ACK", { ...relay.policy, revision, console_accepted: true, ssh_accepted: true, accepted: [], rejected: [] })
    }
    await add("one")
    await advance(50)
    await peer.closed
    expect(peer.goaway).toBe("protocol_violation")
  })

  test("what the relay reports on a connection that is no longer current is ignored", async () => {
    const { ctx, relay, peer, pass, settle, connected } = await running()
    await pass(80_000)
    peer.drain()
    const held: Routes[] = []
    relay.onRoutes = (_, routes) => void held.push(routes)
    await settle()
    await until(() => held.length === 1)
    peer.control("PLAN_UPDATE", { ...relay.policy, plan: "free" })
    await settle()
    expect(storedPolicy(ctx)).toMatchObject({ plan: "oss" })
    expect(sent(peer)).toHaveLength(1)
    relay.onRoutes = (from, routes) => from.apply(routes)
    relay.connections[1]!.apply(held[0]!)
    await connected(2)
    expect(sent(relay.connections[1]!)).toHaveLength(1)
  })
})

describe("clearing the relay's cached copies", () => {
  const purges = (peer: FakeConnection) => peer.received.map(({ type }) => type).filter((type) => type === "CACHE_PURGE" || type === "SYNC_ROUTES")

  test("a restarted app is purged after the routes are accepted, and again on the next connection if the first one closed before the answer", async () => {
    const { ctx, teamWs, relay, start, connected, settle, pass } = await relayed()
    const blog = addWebSite(ctx, teamWs, { subdomain: "blog", visibility: "public" })
    wantPurge(ctx, teamWs, blog)
    relay.onRequest = () => {}
    start()
    const first = await connected(1)
    await settle()
    expect(purges(first)).toEqual(["SYNC_ROUTES", "CACHE_PURGE"])
    expect(first.received.at(-1)!.body).toMatchObject({ site_id: blog, scope: "site" })
    relay.onRequest = (peer, request) => peer.answer(request)
    first.socket.terminate()
    await pass(MINUTE)
    expect(purges(relay.connections[1]!)).toEqual(["SYNC_ROUTES", "CACHE_PURGE"])
    wantPurge(ctx, teamWs, blog)
    await settle()
    expect(purges(relay.connections[1]!)).toEqual(["SYNC_ROUTES", "CACHE_PURGE", "CACHE_PURGE"])
  })

  test("a relay that replaces a connection before it answered a purge gets it again on the new one", async () => {
    const { ctx, teamWs, relay, start, connected, settle, pass } = await relayed()
    const blog = addWebSite(ctx, teamWs, { subdomain: "blog", visibility: "public" })
    start()
    const first = await connected(1)
    await pass(80_000)
    relay.onRequest = () => {}
    wantPurge(ctx, teamWs, blog)
    await settle()
    first.drain()
    const second = await connected(2)
    await settle()
    expect(purges(second)).toEqual(["SYNC_ROUTES"])
    first.socket.terminate()
    await settle()
    expect(purges(second)).toEqual(["SYNC_ROUTES", "CACHE_PURGE"])
  })

  test("with public pages at the relay turned off nothing is purged, then or later", async () => {
    const { ctx, teamWs, relay, start, connected, settle, pass, set } = await relayed()
    const blog = addWebSite(ctx, teamWs, { subdomain: "blog", visibility: "public" })
    ctx.config.relay.l7_public_edge = false
    wantPurge(ctx, teamWs, blog)
    const client = start()
    await connected(1)
    await settle()
    expect(() => client.purgeCache(blog)).toThrow(/keeps no cached copies/)
    set({ l7_public_edge: true })
    await connected(2)
    await pass(MINUTE)
    expect(relay.connections.map(purges)).toEqual([["SYNC_ROUTES"], ["SYNC_ROUTES"]])
  })

  test("a person's request reaches the relay, and one that is unanswered when hortus stops fails", async () => {
    const { ctx, teamWs, relay, start, connected, settle } = await relayed()
    const blog = addWebSite(ctx, teamWs, { subdomain: "blog", visibility: "public" })
    const client = start()
    const peer = await connected(1)
    await client.purgeCache(blog, ["/assets/"])
    expect(peer.received.at(-1)!.body).toMatchObject({ site_id: blog, scope: "prefix", prefixes: ["/assets/"] })
    relay.onRequest = () => {}
    const unanswered = expect(client.purgeCache(blog)).rejects.toMatchObject({ code: "relay_unavailable" })
    await settle()
    await client.stop()
    await unanswered
  })
})

describe("custom domains", () => {
  const BRAND = "mybrand.net"
  const TARGETS = { cname_target: "edge.example.dev", ipv4: ["93.184.216.34"], ipv6: ["2606:2800:220:1::1"] }

  async function attached({ wwwRedirect = false } = {}) {
    const world = await relayed()
    const { ctx, teamWs, alice, relay } = world
    Object.assign(relay.policy, { edge_dns_targets: TARGETS })
    const site = addWebSite(ctx, teamWs, { subdomain: "shop", visibility: "public", created: "2020-01-01T00:00:00Z" })
    const client = world.start()
    const peer = await world.connected(1)
    const set = (domain: string, www = wwwRedirect) => setSiteDomain(ctx, alice, site, { domain, wwwRedirect: www })
    set(BRAND)
    await world.pass(REPORTS_APART)
    const domain = () => domainOf(ctx, site)!
    const domains = (from = peer) => sent(from).map(({ web_sites }) => web_sites.map(({ custom_domain }) => custom_domain ?? null))
    const point = () => {
      const { name, value } = siteRelay(ctx, { id: site, subdomain: "shop" })!.customDomain!.dns.txt
      relay.dns
        .set(name, { txt: ["v=other", value] })
        .set(BRAND, { a: TARGETS.ipv4 })
        .set(`www.${BRAND}`, { cname: "edge.example.dev" })
    }
    const check = () => checkSiteDomain(ctx, alice, site)
    return { ...world, client, peer, site, setDomain: set, domain, domains, point, check }
  }

  test("a new domain and the end of one are sent at once, and a www redirect is collected with other changes", async () => {
    const w = await attached()
    expect(w.domains()).toEqual([[null], [BRAND]])
    w.setDomain("other.net")
    await w.settle()
    expect(w.domains().at(-1)).toEqual(["other.net"])
    w.setDomain("other.net", true)
    await w.settle()
    expect(sent(w.peer)).toHaveLength(3)
    await w.pass(50)
    expect(sent(w.peer).at(-1)!.web_sites).toEqual([
      { site_id: w.site, subdomain: "shop", visibility: "public", custom_domain: "other.net", www_redirect: true },
    ])
    w.setDomain("other.net", false)
    await w.settle()
    expect(sent(w.peer)).toHaveLength(5)
    removeSiteDomain(w.ctx, w.alice, w.site)
    await w.settle()
    expect(w.domains().at(-1)).toEqual([null])
  })

  test("the web base domain gets its certificate like any other, while a redirect from its www address fails alone", async () => {
    const w = await attached({ wwwRedirect: true })
    w.point()
    w.ctx.config.web.base_domain = BRAND
    w.relay.instances[0]!.webBaseDomain = BRAND
    w.peer.socket.terminate()
    await w.settle()
    await w.nextAttempt()
    await w.connected(2)
    await w.check()
    await w.pass(REPORTS_APART)
    expect(w.domain()).toMatchObject({ www_redirect: 1, status: "active", error: null, www_status: "error", www_error: "invalid_domain" })
    w.setDomain(BRAND, false)
    await w.pass(REPORTS_APART)
    expect(w.domain()).toMatchObject({ status: "active", www_status: "disabled", www_error: null })
    expect(w.relay.violations).toEqual([])
  })

  test("a redirect from a www address that has become the web base domain fails alone", async () => {
    const w = await attached({ wwwRedirect: true })
    w.point()
    w.ctx.config.web.base_domain = `www.${BRAND}`
    w.relay.instances[0]!.webBaseDomain = `www.${BRAND}`
    w.peer.socket.terminate()
    await w.settle()
    await w.nextAttempt()
    await w.connected(2)
    await w.check()
    await w.pass(REPORTS_APART)
    expect(w.domain()).toMatchObject({ status: "active", www_status: "error", www_error: "invalid_domain" })
  })

  test("a blocked domain also blocks the app addresses under it, but not the custom domain of another app", async () => {
    const w = await attached()
    w.point()
    await w.check()
    await w.pass(REPORTS_APART)
    for (const subdomain of ["blog", "blogs"]) addWebSite(w.ctx, w.teamWs, { subdomain, visibility: "public" })
    await w.pass(50)
    await w.pass(REPORTS_APART)
    const block = async (domain: string) => {
      w.relay.blockedDomains = [domain]
      w.relay.changePolicy({ blocked_domains: [{ domain, reason: "abuse" }] })
      await w.pass(2 * REPORTS_APART)
      return w.ctx.db.all("SELECT subdomain, enabled, last_error FROM workspace_web_sites ORDER BY subdomain")
    }
    const on = { enabled: 1, last_error: null }
    const blocked = { enabled: 0, last_error: "relay_blocked_sni" }
    expect(await block("blog.demo.hortus.app")).toEqual([
      { subdomain: "blog", ...blocked },
      { subdomain: "blogs", ...on },
      { subdomain: "shop", ...on },
    ])
    expect(w.domain()).toMatchObject({ status: "active", error: null })
    expect((await block("demo.hortus.app")).map((site) => (site as typeof on).last_error)).toEqual(Array(3).fill("relay_blocked_sni"))
    expect(w.relay.violations).toEqual([])
  })

  test("a domain above another server's names isn't allowed", async () => {
    const w = await attached()
    w.relay.instances.push({ id: "other", publicKey: "", consoleHost: "hortus.other.net", webBaseDomain: "apps.another.net" })
    for (const domain of ["other.net", "another.net"]) {
      w.setDomain(domain)
      await w.pass(REPORTS_APART)
      expect(w.domain(), domain).toMatchObject({ status: "error", error: "invalid_domain" })
    }
  })

  test("a new domain waits for a reply that is due, while the end of one doesn't", async () => {
    const w = await attached()
    const held: (() => void)[] = []
    w.relay.onRoutes = (peer, routes) => void held.push(() => peer.apply(routes))
    addWebSite(w.ctx, w.teamWs, { subdomain: "more" })
    await w.pass(50)
    removeSiteDomain(w.ctx, w.alice, w.site)
    await w.settle()
    expect(held).toHaveLength(2)
    w.setDomain("other.net")
    await w.pass(100)
    expect(held).toHaveLength(2)
    held[1]!()
    await w.settle()
    expect(w.domains().at(-1)).toEqual(["other.net", null])
  })

  test("from the first missing record to the certificate, every step of the relay shows up", async () => {
    const w = await attached({ wwwRedirect: true })
    expect(w.domain()).toMatchObject({ status: "pending_dns", error: "dns_txt_missing", www_status: "pending_dns", www_error: null })
    expect(siteRelay(w.ctx, { id: w.site, subdomain: "shop" })).toMatchObject({
      edge: { status: "active", certNotAfter: expect.any(String) },
      customDomain: { observed: { a: [], txtMatched: false }, dns: { cnameTarget: "edge.example.dev", ipv4: TARGETS.ipv4, ipv6: TARGETS.ipv6 } },
    })

    w.point()
    w.relay.dns.set(BRAND, { a: [...TARGETS.ipv4, "93.184.216.99"] })
    await w.check()
    expect(w.domain()).toMatchObject({ status: "pending_dns", error: "dns_mixed_ips" })
    expect(siteRelay(w.ctx, { id: w.site, subdomain: "shop" })!.customDomain!.observed).toMatchObject({ txtMatched: true, unexpectedIps: ["93.184.216.99"] })

    w.point()
    w.relay.issuesCertificates = false
    await w.pass(5000)
    await w.check()
    expect(w.domain()).toMatchObject({ status: "provisioning_tls", error: null, www_status: "provisioning_tls" })
    w.relay.issuesCertificates = true
    w.relay.issue(BRAND)
    await w.pass(REPORTS_APART)
    expect(w.domain()).toMatchObject({
      status: "active",
      www_status: "active",
      cert_not_after: expect.any(String),
      observed: expect.any(String),
      observed_www: expect.stringContaining("edge.example.dev"),
    })
    expect(w.ctx.db.all("SELECT 1 FROM notifications")).toEqual([])
  })

  test("checks that a person asks for stay within the relay's limits", async () => {
    const w = await attached()
    for (let i = 0; i < 12; i++) {
      await expect(w.check()).resolves.toBeUndefined()
      await expect(w.check()).rejects.toMatchObject({ status: 429 })
      await w.pass(5000)
    }
    expect(w.peer.received.filter(({ type }) => type === "CUSTOM_DOMAIN_VERIFY")).toHaveLength(12)
  })

  test("a domain that another server takes over stops, and is asked for again only when a person turns it back on", async () => {
    const w = await attached()
    w.point()
    await w.check()
    await w.pass(REPORTS_APART)
    expect(w.domain()).toMatchObject({ status: "active" })
    w.relay.update("custom_domain", BRAND, { status: "error", error: "domain_reclaimed" })
    await w.pass(REPORTS_APART)
    expect(w.domain()).toMatchObject({ status: "error", error: "domain_reclaimed", cert_not_after: null })
    expect(w.domains().at(-1)).toEqual([null])
    await w.pass(MINUTE)
    expect(w.domains().at(-1)).toEqual([null])
    resumeSiteDomain(w.ctx, w.alice, w.site)
    await w.settle()
    expect(w.domains().at(-1)).toEqual([BRAND])
    await w.pass(REPORTS_APART)
    expect(w.domain()).toMatchObject({ status: "active", error: null })
  })

  test("a status that the relay reports while newer routes are unanswered is left to what follows the reply", async () => {
    const w = await attached()
    w.relay.onRoutes = () => {}
    removeSiteDomain(w.ctx, w.alice, w.site)
    w.setDomain(BRAND)
    addWebSite(w.ctx, w.teamWs, { subdomain: "more" })
    await w.pass(50)
    const before = w.domain()
    w.relay.update("custom_domain", BRAND, { status: "blocked", error: "blocked_domain" })
    await w.settle()
    expect(w.domain()).toEqual(before)
    w.relay.domains.set(BRAND, { status: "pending_dns" })
    w.peer.apply(sent(w.peer).at(-1)!)
    await w.pass(REPORTS_APART)
    expect(w.domain()).toMatchObject({ status: "pending_dns", error: "dns_txt_missing" })
  })

  test("a relay that reports statuses without end changes the database once a second, and the last ones count", async () => {
    const w = await attached()
    const commits = vi.fn()
    const { onCommit } = w.ctx.db
    w.ctx.db.onCommit = () => {
      commits()
      onCommit()
    }
    await w.pass(REPORTS_APART)
    for (let i = 1; i <= 2000; i++) {
      w.relay.update("custom_domain", BRAND, { status: "pending_dns", error: i % 2 ? "dns_txt_missing" : "dns_mixed_ips", message: `check ${i}` })
      w.relay.update("subdomain", "shop.demo.hortus.app", { status: "provisioning_tls", message: `order ${i}` })
    }
    await w.settle()
    expect(commits.mock.calls.length).toBe(1)
    await w.pass(REPORTS_APART)
    expect(commits.mock.calls.length).toBe(2)
    expect(w.domain()).toMatchObject({ status: "pending_dns", error: "dns_mixed_ips", message: "check 2000" })
    expect(siteRelay(w.ctx, { id: w.site, subdomain: "shop" })!.edge).toMatchObject({ status: "provisioning_tls", message: "order 2000" })
    expect(sent(w.peer)).toHaveLength(2)
  })

  test("what a status leaves out because it hasn't changed is taken from the one before, also when both come within a second", async () => {
    const w = await attached({ wwwRedirect: true })
    w.relay.update("subdomain", "shop.demo.hortus.app", { message: "starts the pause" })
    const observed = { a: ["93.184.216.34"], aaaa: [], txt_matched: true, unexpected_ips: [] }
    const cert_not_after = "2099-01-01T00:00:00Z"
    w.relay.update("custom_domain", BRAND, { status: "active", error: undefined, www_status: "provisioning_tls", cert_not_after, observed })
    w.relay.update("custom_domain", BRAND, { www_status: "active" })
    await w.pass(REPORTS_APART)
    expect(w.domain()).toMatchObject({ status: "active", www_status: "active", cert_not_after, observed: expect.stringContaining('"txt_matched":true') })
  })

  test("a domain that the relay stopped stays stopped, also when another status follows within the same second", async () => {
    const w = await attached()
    w.relay.update("subdomain", "shop.demo.hortus.app", { message: "starts the pause" })
    w.relay.update("custom_domain", BRAND, { status: "error", error: "domain_reclaimed" })
    w.relay.update("custom_domain", BRAND, { status: "active", error: undefined })
    await w.pass(REPORTS_APART)
    expect(w.domain()).toMatchObject({ status: "error", error: "domain_reclaimed" })
    expect(w.domains().at(-1)).toEqual([null])
  })

  test("the answer to a person's check is newer than the statuses that were still waiting", async () => {
    const w = await attached()
    w.relay.onRequest = (peer, request) => {
      w.relay.update("subdomain", "shop.demo.hortus.app", { message: "starts the pause" })
      w.relay.update("custom_domain", BRAND, { status: "pending_dns", error: "dns_txt_missing", message: "before the check" })
      w.point()
      w.relay.issuesCertificates = false
      peer.answer(request)
    }
    await w.check()
    const answered = w.domain()
    expect(answered).toMatchObject({ status: "provisioning_tls", error: null })
    await w.pass(5 * REPORTS_APART)
    expect(w.domain()).toEqual(answered)
  })

  test("a status that was waiting doesn't count for a domain that a person removed and set again meanwhile", async () => {
    const w = await attached()
    w.relay.update("subdomain", "shop.demo.hortus.app", { message: "starts the pause" })
    w.relay.update("custom_domain", BRAND, { status: "blocked", error: "blocked_domain" })
    await w.peer.sync()
    removeSiteDomain(w.ctx, w.alice, w.site)
    await w.settle()
    w.setDomain(BRAND)
    const before = w.domain()
    await advance(REPORTS_APART)
    expect(w.domain()).toEqual(before)
    await w.pass(2 * REPORTS_APART)
    expect(w.domain()).toMatchObject({ status: "pending_dns", error: "dns_txt_missing" })
  })

  test("a report on a connection that was replaced is ignored, and of an answer there only the DNS results count", async () => {
    const w = await attached()
    await w.pass(80_000)
    let answer!: () => void
    w.relay.onRequest = (peer, request) => (answer = () => peer.answer(request))
    const checked = w.check()
    await until(() => answer)
    w.peer.drain()
    const second = await w.connected(2)
    expect(w.client.current!.connId).toBe(second.hello!.conn_id)
    w.relay.issuesCertificates = false
    w.point()
    const before = w.domain()
    const report = { hostname_kind: "custom_domain", site_id: w.site, hostname: BRAND, status: "active", checked_at: "2026-01-01T00:00:00Z" }
    w.peer.control("EDGE_TLS_STATUS", report)
    await w.settle()
    expect(w.domain()).toEqual(before)
    answer()
    await checked
    expect(w.relay.stateOf("custom_domain", BRAND)).toMatchObject({ status: "provisioning_tls" })
    expect(w.domain()).toEqual({ ...before, observed: expect.stringContaining('"txt_matched":true') })
  })

  test("a connection without custom domains pauses them once its routes are confirmed, not when it opens or fails", async () => {
    const w = await attached()
    const held: (() => void)[] = []
    w.relay.capabilities = ["tls_alpn01", "dns01_wildcard", "l7_public_edge"]
    w.relay.onRoutes = (peer, routes) => void held.push(() => peer.apply(routes))
    await w.pass(80_000)
    w.peer.drain()
    await until(() => held.length === 1)
    await w.settle()
    expect(w.domain()).toMatchObject({ status: "pending_dns" })
    held[0]!()
    await w.settle()
    expect(w.domain()).toMatchObject({ status: "paused_disabled", error: null })
    const title = () => w.ctx.db.get<{ title: string }>("SELECT title FROM notifications WHERE event_type = 'web_address_problem'")?.title
    expect(title()).toContain(`(${BRAND}): The Relay doesn't serve custom domains`)
    expect(() => resumeSiteDomain(w.ctx, w.alice, w.site)).toThrow("Ask a System Admin to check the Relay settings.")
  })

  test("an app that is turned off takes its domain out of the routes with itself", async () => {
    const w = await attached()
    await setSiteEnabled(w.ctx, w.alice, w.site, false)
    await w.settle()
    expect(w.domains().at(-1)).toEqual([])
    expect(w.domain()).toMatchObject({ status: "paused_disabled" })
    w.relay.update("custom_domain", BRAND, { status: "active" })
    await w.settle()
    expect(w.domain()).toMatchObject({ status: "paused_disabled" })
  })
})

describe("being superseded", () => {
  const supersede = (peer: FakeConnection, by_conn_id?: string) => peer.end("GOAWAY", { code: "superseded", by_conn_id })

  test("by a connection that this server opened before a restart, the client just connects again", async () => {
    const { ctx, start, connected, pass, alerts } = await relayed()
    const before = newConnId(ctx)
    start()
    const peer = await connected(1)
    supersede(peer, before)
    await pass(1000)
    expect(dials.count).toBe(2)
    await connected(2)
    expect(alerts()).toEqual([])
  })

  test.each([
    ["another server", () => "someone-elses-connection"],
    ["a connection without a name", () => undefined],
    [
      "a connection this server opened too long ago",
      (ctx: Ctx) => {
        const id = newConnId(ctx)
        ctx.db.run("UPDATE relay_conn_ids SET created = ?", new Date(Date.now() - 11 * MINUTE).toISOString())
        return id
      },
    ],
  ])(
    "by %s, the client waits 15 minutes and reports it once a day",
    async (_, by) => {
      const { ctx, relay, start, connected, pass, alerts } = await relayed()
      start()
      for (let count = 1; count <= 4; count++) {
        const peer = await connected(count)
        if (count < 4) await pass(80_000)
        if (count === 3) await pass(24 * 60 * MINUTE)
        supersede(peer, by(ctx))
        await pass(15 * MINUTE - 1000)
        expect(dials.count).toBe(count)
        expect(alerts()).toHaveLength(count < 3 ? 1 : 2)
        await pass(1000)
        expect(dials.count).toBe(count + 1)
      }
      await connected(5)
      expect(alerts()[0]!.title).toMatch(/^Another server connected .* Stop hortus on the other server/)
      expect(relay.violations).toEqual([])
    },
    60_000,
  )

  test("a restarted daemon takes over from the connections the relay still has", async () => {
    const { ctx, relay, start, connected, settle } = await relayed()
    const crashed = start()
    const first = await connected(1)
    await settle()
    vi.spyOn(crashed, "routesChanged")
    const again = start()
    const second = await connected(2)
    expect(second.hello!.replacing_conn_id).toBeNull()
    expect(sent(second)[0]!.revision).toBe(1)
    expect(await first.closed).toBe(1000)
    await settle()
    expect(again.current!.connId).toBe(second.hello!.conn_id)
    expect(relay.active).toBe(second)
    expect(activeEnrollment(ctx)!.joined).toBe(1)
    await crashed.stop()
  })
})

describe("turning relay use off", () => {
  const off = { enabled: false }
  const on = { enabled: true }
  const state = (ctx: Ctx) => {
    const { status, joined } = activeEnrollment(ctx)!
    return { status, joined }
  }
  const DONE = { status: "enrolled", joined: 0 }

  test("the relay is told on the current connection, and once it confirms nothing connects again", async () => {
    const { ctx, relay, set, client, pass, settle, connected, first } = await running()
    await pass(80_000)
    first.drain()
    await settle()
    const second = await connected(2)
    set(off)
    expect(state(ctx)).toEqual({ status: "leaving", joined: 1 })
    await pass(1000)
    expect(await second.closed).toBe(4000)
    expect(second.goaway).toBe("instance_leaving")
    expect(await first.closed).toBe(1000)
    await settle()
    expect(state(ctx)).toEqual(DONE)
    expect(client.current).toBeNull()
    await pass(20 * MINUTE)
    expect([dials.count, relay.deletions]).toEqual([2, 1])
    set(on)
    await connected(3)
  })

  async function running() {
    const world = await relayed()
    const client = world.start()
    return { ...world, client, first: await world.connected(1) }
  }

  test("answers that are on their way still reach their visitors, such as the one to the person who turns it off", async () => {
    const { relay, set, settle, passedOn, pass, first } = await running()
    const visitor = relay.open({ purpose: "CONSOLE_HTTP", name: "demo.hortus.me" })
    await settle()
    set(off)
    await pass(100)
    passedOn[0]!.write("It is off now.")
    await pass(1000)
    expect(String(visitor.read())).toBe("It is off now.")
    expect(await first.closed).toBe(4000)
  })

  test("a server that never connected has nothing to tell", async () => {
    const { ctx, relay, start, set, failed, pass } = await relayed()
    relay.onUpgrade = () => HTTP("500 Oops")
    start()
    await failed(1)
    set(off)
    await pass(20 * MINUTE)
    expect(dials.count).toBe(1)
    expect(state(ctx)).toEqual(DONE)
  })

  test("without a connection the relay is told as soon as it can be reached, also after a restart, skipping the usual checks", async () => {
    const { ctx, relay, set, client, pass, first, start, failed, attempted } = await running()
    relay.onUpgrade = () => HTTP("500 Oops")
    first.socket.terminate()
    await first.closed
    set(off)
    await pass(1000)
    await failed(2)
    await client.stop()
    start()
    await pass(1000)
    await failed(3)
    relay.onUpgrade = null
    relay.onHello = (peer, hello) => peer.authenticate(hello, { console_host: "renamed.hortus.me" })
    ctx.config.relay.endpoint = null
    await pass(2000)
    expect(await (await attempted(2)).closed).toBe(4000)
    expect(relay.connections[1]!.received.map(({ type }) => type)).toEqual(["HELLO", "GOAWAY"])
    await pass(20 * MINUTE)
    expect(state(ctx)).toEqual(DONE)
    expect(dials.count).toBe(4)
  })

  test("a relay that closes without confirming is told again", async () => {
    const { ctx, relay, set, first, pass, settle, attempted } = await running()
    relay.answersGoaway = false
    set(off)
    await pass(1000)
    expect(first.goaway).toBe("instance_leaving")
    first.socket.close(1000)
    await first.closed
    await settle()
    expect(state(ctx).status).toBe("leaving")
    relay.answersGoaway = true
    await pass(1000)
    expect(await (await attempted(2)).closed).toBe(4000)
    await settle()
    expect(state(ctx)).toEqual(DONE)
  })

  test("after 7 days without an answer hortus gives up and says once what the relay may still have", async () => {
    const { ctx, relay, set, first, pass, failed, client, start, alerts } = await running()
    relay.onUpgrade = () => HTTP("429 Later", "Retry-After: 900\r\n")
    first.socket.terminate()
    await first.closed
    set(off)
    await pass(1000)
    await failed(2)
    await client.stop()
    vi.setSystemTime(Date.now() + 7 * 24 * 60 * MINUTE - 16 * MINUTE)
    start()
    await pass(1000)
    await failed(3)
    await pass(15 * MINUTE)
    await failed(4)
    expect(alerts()).toEqual([])
    await pass(60 * MINUTE)
    expect(dials.count).toBe(4)
    expect(state(ctx)).toEqual(DONE)
    expect(alerts()).toEqual([expect.objectContaining({ title: expect.stringMatching(/^For 7 days .* may still hold .* Ask the Relay's operator/) })])
  })

  const ENDINGS: [string, (peer: FakeConnection) => void, number][] = [
    ["AUTH_ERROR unknown_instance", (peer) => peer.end("AUTH_ERROR", { code: "unknown_instance" }), 0],
    ["GOAWAY instance_revoked", (peer) => peer.end("GOAWAY", { code: "instance_revoked" }), 0],
    ["AUTH_ERROR instance_suspended", (peer) => peer.end("AUTH_ERROR", { code: "instance_suspended" }), 1],
    ["AUTH_ERROR invalid_signature", (peer) => peer.end("AUTH_ERROR", { code: "invalid_signature" }), 1],
  ]
  test.each(ENDINGS)("%s ends the attempts to tell the relay, with %s", async (_, answer, reports) => {
    const { ctx, relay, start, failed, pass, alerts } = await relayed()
    markJoined(ctx)
    startLeaving(ctx)
    ctx.config.relay.enabled = false
    relay.onHello = answer
    start()
    await pass(1000)
    await failed(1)
    await pass(20 * MINUTE)
    expect(dials.count).toBe(1)
    expect(state(ctx)).toEqual(DONE)
    expect(alerts()).toHaveLength(reports)
    for (const { title } of alerts()) expect(title).toContain("may still hold this server's addresses")
  })

  test("a relay that speaks only another protocol version ends the attempts to tell it, like a refusal", async () => {
    const { ctx, relay, start, failed, pass, alerts } = await relayed()
    markJoined(ctx)
    startLeaving(ctx)
    ctx.config.relay.enabled = false
    relay.onConnect = (peer) => peer.challenge({ protocol: "hrp/2" })
    start()
    await pass(1000)
    await failed(1)
    await pass(20 * MINUTE)
    expect(dials.count).toBe(1)
    expect(state(ctx)).toEqual(DONE)
    expect(alerts()).toEqual([expect.objectContaining({ title: expect.stringMatching(/may still hold this server's addresses .* too many versions apart/) })])
  })

  test("a relay that limits the attempts is told again later", async () => {
    const { ctx, relay, start, failed, pass, attempted } = await relayed()
    markJoined(ctx)
    startLeaving(ctx)
    ctx.config.relay.enabled = false
    relay.onHello = (peer) => peer.end("AUTH_ERROR", { code: "rate_limited", retry_after_s: 60 })
    start()
    await pass(1000)
    await failed(1)
    relay.onHello = (peer, hello) => peer.authenticate(hello)
    await pass(MINUTE)
    expect(await (await attempted(2)).closed).toBe(4000)
  })

  test("turned off during a dial, the dial is given up and the relay told; turned on again meanwhile, the client connects once that has ended", async () => {
    const { ctx, relay, set, first, settle, pass, connected } = await running()
    relay.onHello = () => {}
    set({ l7_public_edge: false })
    await until(() => relay.connections[1]?.hello)
    relay.answersGoaway = false
    set(off)
    await pass(1000)
    expect(first.goaway).toBe("instance_leaving")
    await relay.connections[1]!.closed
    set(on)
    expect(state(ctx)).toEqual({ status: "enrolled", joined: 1 })
    await pass(5000)
    expect(dials.count).toBe(2)
    relay.onHello = (peer, hello) => peer.authenticate(hello)
    relay.answersGoaway = true
    first.socket.close(4000)
    await settle()
    expect(dials.count).toBe(3)
    const next = await connected(3)
    expect(next.hello!.replacing_conn_id).toBeNull()
    expect(state(ctx)).toEqual({ status: "enrolled", joined: 1 })
  })

  test("turned on again during the dial that was to tell the relay, the client connects as usual", async () => {
    const { ctx, relay, set, first, pass, connected } = await running()
    first.socket.terminate()
    await first.closed
    set(off)
    relay.onHello = () => {}
    await pass(1000)
    await until(() => relay.connections[1]?.hello)
    relay.onHello = (peer, hello) => peer.authenticate(hello)
    set(on)
    const next = await connected(3)
    expect(next.received.map(({ type }) => type)).toEqual(["HELLO", "SYNC_ROUTES"])
    expect([relay.deletions, state(ctx).status]).toEqual([0, "enrolled"])
  })
})

describe("stopping", () => {
  async function two() {
    const world = await relayed()
    const client = world.start()
    const first = await world.connected(1)
    await world.pass(80_000)
    first.drain()
    await world.settle()
    return { ...world, client, first, second: await world.connected(2) }
  }

  test("every connection is told that the server is stopping, the current one last, and nothing happens afterwards", async () => {
    const { ctx, client, first, second, pass, teamWs } = await two()
    const order: string[] = []
    const { close } = Object.getPrototypeOf(client.current!) as { close: (this: object, code: string) => Promise<unknown> }
    vi.spyOn(Object.getPrototypeOf(client.current!), "close").mockImplementation(function (this: unknown, ...args: unknown[]) {
      order.push((this as { connId: string }).connId)
      return close.call(this as object, args[0] as string)
    })
    await client.stop()
    expect(order).toEqual([first, second].map(({ hello }) => hello!.conn_id))
    expect([first.goaway, second.goaway]).toEqual(["daemon_shutdown", "daemon_shutdown"])
    addWebSite(ctx, teamWs)
    client.settingsChanged()
    await pass(20 * MINUTE)
    expect(dials.count).toBe(2)
  })

  test("the connections stay open until the people connected over SSH have been told", async () => {
    const { client, second } = await two()
    let told = () => {}
    const stopped = client.stop(new Promise<void>((resolve) => (told = resolve)))
    await advance(500)
    await second.sync()
    expect(second.goaway).toBeNull()
    told()
    await stopped
    expect(second.goaway).toBe("daemon_shutdown")
  })

  test("a relay that doesn't answer holds the shutdown up for at most 4 seconds", async () => {
    const { relay, client, first, second } = await two()
    relay.answersGoaway = false
    first.socket.pause()
    second.socket.pause()
    let stopped = false
    void client.stop().then(() => (stopped = true))
    await until(() => vi.getTimerCount() > 0)
    await advance(3_900)
    expect(stopped).toBe(false)
    await advance(100)
    await until(() => stopped)
    first.socket.terminate()
    second.socket.terminate()
  })

  test.each([
    ["before the relay answers the upgrade", (relay: FakeRelay, reached: () => void) => void (relay.onUpgrade = () => (reached(), null))],
    ["during the handshake", (relay: FakeRelay, reached: () => void) => void (relay.onHello = reached)],
  ])("an attempt %s is called off", async (_, hold) => {
    const { relay, start, pass } = await relayed()
    let there = false
    hold(relay, () => (there = true))
    const client = start()
    await until(() => there)
    await client.stop()
    await pass(20 * MINUTE)
    expect(dials.count).toBe(1)
  })

  test("a handover is called off, and the connection it was to replace is closed properly", async () => {
    const { relay, client, second, set } = await two()
    relay.onHello = () => {}
    set({ l7_public_edge: false })
    await until(() => relay.connections[2]?.hello)
    await client.stop()
    expect([second.goaway, relay.connections[2]!.goaway]).toEqual(["daemon_shutdown", null])
    expect(dials.count).toBe(3)
  })

  test("waiting for the relay to confirm that it was turned off doesn't hold the shutdown up, and goes on after the restart", async () => {
    const { ctx, relay, client, set, second, start, pass } = await two()
    relay.answersGoaway = false
    set({ enabled: false })
    await pass(1000)
    expect(second.goaway).toBe("instance_leaving")
    let stopped = false
    void client.stop().then(() => (stopped = true))
    await advance(4000)
    await until(() => stopped)
    expect(activeEnrollment(ctx)!.status).toBe("leaving")
    relay.answersGoaway = true
    start()
    await pass(1000)
    await until(() => relay.deletions === 1)
  })
})

describe("enrolling again", () => {
  async function enrolledAgain() {
    const world = await relayed()
    const { ctx, relay, start, connected } = world
    const client = start()
    const old = await connected(1)
    const publicKey = beginEnrollment(ctx, relay.endpoint, "another token")
    const names = { instanceId: "second", consoleHost: "demo.hortus.me", webBaseDomain: "demo.hortus.app" }
    relay.instances.push({ id: names.instanceId, publicKey, consoleHost: names.consoleHost, webBaseDomain: names.webBaseDomain })
    const complete = () => completeEnrollment(ctx, publicKey, { ...names, policy: {} })
    return { ...world, client, old, publicKey, complete }
  }

  test("the old enrollment's connection is closed and the new identity connects at once, as a connection of its own", async () => {
    const { client, old, publicKey, complete, connected, relay } = await enrolledAgain()
    complete()
    client.settingsChanged()
    const peer = await connected(2)
    expect(peer.hello!.pubkey.toString("base64url")).toBe(publicKey)
    expect(peer.hello!.replacing_conn_id).toBeNull()
    expect(client.current!.connId).toBe(peer.hello!.conn_id)
    await until(() => old.socket.readyState === old.socket.CLOSED)
    expect(relay.deletions).toBe(0)
  })

  test("the old enrollment's connection gets no routes of the new one", async () => {
    const { ctx, client, old, complete, connected, teamWs } = await enrolledAgain()
    const before = sent(old).length
    ctx.db.tx(() => {
      complete()
      addWebSite(ctx, teamWs, { subdomain: "new" })
    })
    client.settingsChanged()
    expect(listed(await connected(2))).toEqual([["new"]])
    expect(sent(old)).toHaveLength(before)
  })
})

describe("what the client reports", () => {
  test("since when it is connected, and otherwise what went wrong last, until it is connected again", async () => {
    const { relay, start, connected, pass } = await relayed()
    relay.onUpgrade = () => HTTP("503 Service Unavailable")
    const client = start()
    await pass(0)
    expect([client.connectedSince, client.problem]).toEqual([null, expect.stringContaining("HTTP 503")])
    relay.onUpgrade = null
    await pass(60_000)
    await connected(1)
    expect([client.connectedSince, client.problem]).toEqual([expect.stringMatching(/^\d{4}-.*Z$/), null])
  })
})

describe("errors of its own", () => {
  test("an error while the routes are read is logged, doesn't reach the code that changed them, and the routes go out later", async () => {
    const { ctx, start, connected, pass, teamWs, settle } = await relayed()
    const logged = vi.spyOn(console, "error").mockImplementation(() => {})
    start()
    const peer = await connected(1)
    const all = vi.spyOn(ctx.db, "all").mockImplementation(() => {
      throw new Error("disk I/O error")
    })
    addWebSite(ctx, teamWs, { subdomain: "blog" })
    await settle()
    expect(logged).toHaveBeenCalledOnce()
    await pass(1000)
    expect(logged).toHaveBeenCalledTimes(2)
    all.mockRestore()
    await pass(2100)
    expect(listed(peer)).toEqual([[], ["blog"]])
    expect(dials.count).toBe(1)
  })

  test("an error right after connecting leaves a connection that gets its routes later", async () => {
    const { ctx, start, connected, pass } = await relayed()
    vi.spyOn(console, "error").mockImplementation(() => {})
    start()
    const all = vi.spyOn(ctx.db, "all").mockImplementation(() => {
      throw new Error("disk I/O error")
    })
    await pass(500)
    await pass(500)
    all.mockRestore()
    await pass(2000)
    const peer = await connected(1)
    expect(sent(peer)).toHaveLength(1)
  })

  test("an error while a message from the relay is handled closes that connection, and the client connects again", async () => {
    const { ctx, relay, start, connected, pass } = await relayed()
    vi.spyOn(console, "error").mockImplementation(() => {})
    start()
    const peer = await connected(1)
    const run = vi.spyOn(ctx.db, "run").mockImplementation(() => {
      throw new Error("database or disk is full")
    })
    relay.changePolicy({ plan: "free" })
    await peer.closed
    run.mockRestore()
    await pass(1000)
    await connected(2)
  })

  test("an enrollment that can't be read is tried again after a delay instead of in a loop", async () => {
    const { ctx, start, pass } = await relayed()
    const logged = vi.spyOn(console, "error").mockImplementation(() => {})
    const get = vi.spyOn(ctx.db, "get").mockImplementation(() => {
      throw new Error("disk I/O error")
    })
    start()
    for (let i = 0; i < 12; i++) await pass(30_000)
    expect(logged.mock.calls.length).toBeGreaterThan(10)
    expect(logged.mock.calls.length).toBeLessThan(20)
    get.mockRestore()
    await pass(30_000)
    expect(dials.count).toBe(1)
  })
})
