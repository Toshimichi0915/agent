import dns from "node:dns"
import { getEventListeners } from "node:events"
import { writeFileSync } from "node:fs"
import * as http from "node:http"
import * as https from "node:https"
import { connect, createServer, type AddressInfo, type Server, type Socket } from "node:net"
import { join } from "node:path"
import { pipeline } from "node:stream"
import { createServer as createTlsServer, connect as tlsConnect, type TlsOptions } from "node:tls"
import { afterEach, describe, expect, test, vi } from "vitest"

import { RequestError, type RelayConnection } from "../src/daemon/relay/connection.ts"
import type { ControlType } from "../src/daemon/relay/frames.ts"
import { beginEnrollment, completeEnrollment, isOwnConnId, markJoined, startLeaving, storedPolicy } from "../src/daemon/relay/store.ts"
import { createFakeCa } from "./fake-ca.ts"
import type { FakeConnection, FakeRequest } from "./fake-relay.ts"
import { advance, causeOf, relayWorld, routes, until, useFakeTime } from "./relay-helpers.ts"

type World = Awaited<ReturnType<typeof relayWorld>>

const servers: { server: Server; sockets: Set<Socket> }[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const { server, sockets } of servers.splice(0)) {
    for (const socket of sockets) socket.destroy()
    await new Promise((resolve) => server.close(resolve))
  }
})

async function listen<T extends Server>(server: T): Promise<{ port: number; sockets: Set<Socket> }> {
  const sockets = new Set<Socket>()
  server.on("connection", (socket: Socket) => {
    sockets.add(socket)
    socket.on("error", () => {})
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  servers.push({ server, sockets })
  return { port: (server.address() as AddressInfo).port, sockets }
}

const breather = async () => {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve))
}
const silence = () => vi.spyOn(console, "warn").mockImplementation(() => {})
const purge = (connection: RelayConnection) => connection.request("CACHE_PURGE", { site_id: "s1", scope: "site" })
const failure = (request: Promise<unknown>) =>
  request.then(
    () => expect.unreachable("the request succeeded"),
    (error: unknown) => error as RequestError,
  )

describe("the handshake", () => {
  test("a signed HELLO over the connection's own TLS session is accepted, and what AUTH_OK says is kept", async () => {
    const { ctx, relay, attempt } = await relayWorld()
    relay.capabilities.push("time_travel")
    relay.policy.upgrade_url = "https://relay.example.com/upgrade"
    relay.heartbeatIntervalS = 20
    const connection = await attempt({ replacing: "an-older-connection" })
    const { hello } = relay.connections[0]!
    expect(hello).toMatchObject({ protocol: "hrp/1", instance_id: "demo", transport: "ws", replacing_conn_id: "an-older-connection" })
    expect(hello!.conn_id).toBe(connection.connId)
    expect(isOwnConnId(ctx, connection.connId)).toBe(true)
    expect([...connection.capabilities]).toEqual(["tls_alpn01", "dns01_wildcard", "l7_public_edge", "custom_domains"])
    expect(connection.limits).toMatchObject({ cache_purges_per_min: 60, custom_domain_verifies_per_min: 12 })
    expect(connection).toMatchObject({ heartbeatMs: 20_000, proven: false, closing: false })
    expect(storedPolicy(ctx)).toMatchObject({ plan: "oss", max_web_sites: 0, upgrade_url: "https://relay.example.com/upgrade" })
    expect(ctx.db.get("SELECT joined FROM relay_enrollments")).toEqual({ joined: 1 })
  })

  test("the conn_id is stored before the HELLO goes out", async () => {
    const { ctx, relay, attempt } = await relayWorld()
    relay.onHello = (connection, hello) => connection.end("AUTH_ERROR", { code: isOwnConnId(ctx, hello.conn_id) ? "rate_limited" : "unknown_instance" })
    expect(await causeOf(attempt())).toMatchObject({ kind: "auth_error", code: "rate_limited" })
  })

  test.each([
    [["tls_alpn01", "l7_public_edge", "custom_domains"], ["tls_alpn01", "custom_domains"], ["tls_alpn01"]],
    [["tls_alpn01"], ["tls_alpn01", "dns01_wildcard", "l7_public_edge", "custom_domains"], ["tls_alpn01"]],
    [
      ["tls_alpn01", "l7_public_edge", "custom_domains"],
      ["tls_alpn01", "l7_public_edge"],
      ["tls_alpn01", "l7_public_edge"],
    ],
  ] as const)("offering %j to a relay with %j negotiates %j", async (offered, theirs, negotiated) => {
    const { relay, attempt } = await relayWorld()
    relay.capabilities = [...theirs]
    const connection = await attempt({ capabilities: [...offered] })
    expect(relay.connections[0]!.hello!.capabilities).toEqual(offered)
    expect([...connection.capabilities]).toEqual(negotiated)
  })

  test("limits the relay sends are used, and wrong ones are replaced by the defaults", async () => {
    const { relay, attempt } = await relayWorld()
    relay.policy.limits = { cache_purges_per_min: 5, acme_requests_per_min: "many", edge_max_cache_object_mb: 0 }
    expect((await attempt()).limits).toEqual({
      acme_requests_per_min: 600,
      edge_max_cache_object_mb: 10,
      edge_max_request_body_mb: 25,
      cache_purges_per_min: 5,
      custom_domain_verifies_per_min: 12,
    })
  })

  test.each([
    ["invalid_signature", "intercepts the connection"],
    ["unknown_instance", "run hortus relay on to try again at once. Otherwise, enroll"],
    ["instance_suspended", "suspended"],
    ["protocol_unsupported", "version"],
  ])("AUTH_ERROR %s ends the attempt with a reason of its own", async (code, words) => {
    const { relay, attempt } = await relayWorld()
    relay.onHello = (connection) => connection.end("AUTH_ERROR", { code, message: "ask support" })
    const cause = await causeOf(attempt())
    expect(cause).toMatchObject({ kind: "auth_error", code, retryAfterS: null })
    expect(cause.message).toContain(words)
    expect(cause.message).toContain("ask support")
    expect(await relay.connections[0]!.closed).toBe(1000)
  })

  test("the relay refuses a key that isn't the enrolled one, and an instance it doesn't know", async () => {
    const { ctx, relay, attempt } = await relayWorld()
    completeEnrollment(ctx, beginEnrollment(ctx, relay.endpoint, "other"), {
      instanceId: "demo",
      consoleHost: "demo.hortus.me",
      webBaseDomain: "demo.hortus.app",
      policy: {},
    })
    expect(await causeOf(attempt())).toMatchObject({ code: "invalid_signature" })
    relay.instances = []
    expect(await causeOf(attempt())).toMatchObject({ code: "unknown_instance" })
  })

  test("something that intercepts TLS with a trusted certificate can't pass the signature on", async () => {
    const { ctx, relay, attempt } = await relayWorld()
    const ca = await createFakeCa()
    const options = { ...(await ca.issue("localhost")), ALPNProtocols: ["http/1.1"] }
    const { port } = await listen(
      createTlsServer(options, (socket) => {
        const onward = tlsConnect({
          host: "localhost",
          servername: "localhost",
          port: Number(relay.endpoint.split(":")[1]),
          ca: relay.ca,
          ALPNProtocols: ["http/1.1"],
        })
        pipeline(socket, onward, socket, () => {})
      }),
    )
    writeFileSync(ctx.config.relay.ca_bundle!, ca.cert)
    ctx.config.relay.endpoint = `localhost:${port}`
    expect(await causeOf(attempt())).toMatchObject({ kind: "auth_error", code: "invalid_signature" })
  })

  test("rate_limited says how long to wait, and an unknown code counts as invalid_signature", async () => {
    const { relay, attempt } = await relayWorld()
    relay.onHello = (connection) => connection.end("AUTH_ERROR", { code: "rate_limited", retry_after_s: 42 })
    expect(await causeOf(attempt())).toMatchObject({ kind: "auth_error", code: "rate_limited", retryAfterS: 42 })
    relay.onHello = (connection) => connection.end("AUTH_ERROR", { code: "bad_hair_day" })
    expect(await causeOf(attempt())).toMatchObject({ kind: "auth_error", code: "invalid_signature" })
  })

  test("another protocol version is refused without HELLO or GOAWAY", async () => {
    const { relay, attempt } = await relayWorld()
    relay.onConnect = (connection) => connection.challenge({ protocol: "hrp/2" })
    expect(await causeOf(attempt())).toMatchObject({ kind: "wrong_protocol", message: expect.stringContaining("too many versions apart") })
    expect(relay.connections[0]!.received).toEqual([])
  })

  test("a clock more than 300 seconds off ends the attempt without HELLO or GOAWAY, and one over 60 is only logged", async () => {
    const warned = silence()
    const { ctx, relay, attempt } = await relayWorld()
    const now = Math.floor(Date.now() / 1000)
    relay.onConnect = (connection) => connection.challenge({ server_time: now - 310 })
    const cause = await causeOf(attempt())
    expect(cause).toMatchObject({ kind: "clock" })
    expect(cause.message).toMatch(/differ by 31\d seconds/)
    expect(relay.connections[0]!.received).toEqual([])
    expect(ctx.db.all("SELECT * FROM relay_conn_ids")).toEqual([])
    relay.onConnect = (connection) => connection.challenge({ server_time: now + 290 })
    await attempt()
    expect(warned).toHaveBeenCalledTimes(2)
    relay.onConnect = (connection) => connection.challenge({ server_time: now + 30 })
    await attempt()
    expect(warned).toHaveBeenCalledTimes(2)
  })

  test.each([
    ["instance_id", "other", 'enrolled as "demo"'],
    ["console_host", "other.hortus.me", "console.base_url says demo.hortus.me"],
    ["web_base_domain", "other.hortus.app", "web.base_domain says demo.hortus.app"],
    ["web_base_domain", null, "web apps under no domain"],
  ])("AUTH_OK with another %s (%s) is answered with config_mismatch, and nothing of it is kept", async (member, value, words) => {
    const { ctx, relay, attempt } = await relayWorld()
    relay.onHello = (connection, hello) => connection.authenticate(hello, { [member]: value })
    const cause = await causeOf(attempt())
    expect(cause).toMatchObject({ kind: "config_mismatch" })
    expect(cause.message).toContain(words)
    expect(relay.connections[0]).toMatchObject({ goaway: "config_mismatch", routes: null })
    expect(await relay.connections[0]!.closed).toBe(1000)
    expect(storedPolicy(ctx)).toEqual({})
    expect(ctx.db.get("SELECT joined FROM relay_enrollments")).toEqual({ joined: 0 })
  })

  test("an instance without web hosting matches a relay that has no web base domain for it", async () => {
    const { ctx, relay, attempt } = await relayWorld()
    ctx.config.web.base_domain = null
    relay.instances[0]!.webBaseDomain = null
    expect((await attempt()).closing).toBe(false)
  })

  test("a relay without tls_alpn01 is left with protocol_violation", async () => {
    const { relay, attempt } = await relayWorld()
    relay.capabilities = ["l7_public_edge"]
    expect(await causeOf(attempt())).toMatchObject({ kind: "missing_capability" })
    expect(relay.connections[0]!.goaway).toBe("protocol_violation")
    expect(await relay.connections[0]!.closed).toBe(1002)
  })

  test.each([
    { max_concurrent_streams: 63 },
    { max_concurrent_streams: 513 },
    { heartbeat_interval_s: 4 },
    { heartbeat_interval_s: 31 },
    { max_web_sites: null },
    { capabilities: Array.from({ length: 17 }, (_, i) => `c${i}`) },
  ])("AUTH_OK with %j is a protocol violation", async (members) => {
    const { relay, attempt } = await relayWorld()
    relay.onHello = (connection, hello) => connection.authenticate(hello, members)
    expect(await causeOf(attempt())).toMatchObject({ kind: "violation" })
    expect(relay.connections[0]!.goaway).toBe("protocol_violation")
  })

  test.each<[string, (connection: FakeConnection) => void]>([
    ["AUTH_OK before HELLO", (connection) => connection.control("AUTH_OK", {})],
    ["a heartbeat before AUTH_OK", (connection) => connection.control("HEARTBEAT", { ts: 1 })],
    ["a malformed challenge", (connection) => connection.challenge({ nonce: "short" })],
    ["a stream before AUTH_OK", (connection) => connection.frame({ type: "EOF", stream: 1 })],
    ["a text message", (connection) => connection.socket.send("{}")],
  ])("%s is a protocol violation", async (_, breach) => {
    const { relay, attempt } = await relayWorld()
    relay.onConnect = breach
    expect(await causeOf(attempt())).toMatchObject({ kind: "violation" })
    expect(relay.connections[0]!.goaway).toBe("protocol_violation")
    expect(await relay.connections[0]!.closed).toBe(1002)
  })

  test("a GOAWAY during the handshake ends the attempt with the relay's reason", async () => {
    const { relay, attempt } = await relayWorld()
    relay.onHello = (connection) => connection.end("GOAWAY", { code: "internal_error", message: "database down" })
    const cause = await causeOf(attempt())
    expect(cause).toMatchObject({ kind: "goaway", code: "internal_error" })
    expect(cause.message).toContain("database down")
  })

  test("an instance that is leaving skips all checks of AUTH_OK, says so right away and learns when the relay has deleted everything", async () => {
    const { ctx, relay, attempt } = await relayWorld()
    markJoined(ctx)
    startLeaving(ctx)
    relay.onHello = (connection, hello) => connection.authenticate(hello, { console_host: "other.hortus.me", max_concurrent_streams: "many", capabilities: [] })
    const connection = await attempt()
    expect(await connection.closed).toMatchObject({ kind: "left" })
    expect(relay.connections[0]!.received.map(({ type }) => type)).toEqual(["HELLO", "GOAWAY"])
    expect(relay.connections[0]!.goaway).toBe("instance_leaving")
  })
})

describe("setting up the connection", () => {
  const point = (world: World, port: number) => (world.ctx.config.relay.endpoint = `localhost:${port}`)
  const trust = (world: World, pem: string) => writeFileSync(join(world.ctx.paths.home, "relay-ca.pem"), pem)

  async function tlsRelay(world: World, options: TlsOptions = {}, name = "localhost", validity = {}) {
    const ca = await createFakeCa()
    const { port } = await listen(createTlsServer({ ...(await ca.issue(name, validity)), ALPNProtocols: ["http/1.1"], ...options }))
    point(world, port)
    trust(world, ca.cert)
  }

  test("the pinned key is accepted, and another one is a certificate problem that says so", async () => {
    const world = await relayWorld()
    world.ctx.config.relay.spki_pin = world.relay.pin
    await world.attempt()
    world.ctx.config.relay.spki_pin = "0".repeat(64)
    const cause = await causeOf(world.attempt())
    expect(cause).toMatchObject({ kind: "certificate" })
    expect(cause.message).toContain("pinned key")
    expect(world.relay.connections).toHaveLength(1)
  })

  test("without relay.ca_bundle the system's roots count, which don't include a private authority", async () => {
    const world = await relayWorld()
    world.ctx.config.relay.ca_bundle = null
    const cause = await causeOf(world.attempt())
    expect(cause).toMatchObject({ kind: "certificate" })
    expect(cause.message).toContain("relay.ca_bundle")
  })

  test("a certificate for another name and an expired one are certificate problems", async () => {
    const world = await relayWorld()
    await tlsRelay(world, {}, "other.example.net")
    const wrongName = await causeOf(world.attempt())
    expect(wrongName).toMatchObject({ kind: "certificate" })
    expect(wrongName.message).toContain("altnames")
    await tlsRelay(world, {}, "localhost", { notAfter: new Date("2025-02-01T00:00:00Z") })
    const expired = await causeOf(world.attempt())
    expect(expired).toMatchObject({ kind: "certificate" })
    expect(expired.message).toContain("expired")
  })

  test("a CA bundle that is missing or holds no certificate is a certificate problem that names the file", async () => {
    const world = await relayWorld()
    trust(world, "not a certificate")
    expect((await causeOf(world.attempt())).message).toMatch(/relay-ca\.pem can't be used: it holds no certificate/)
    world.ctx.config.relay.ca_bundle = join(world.ctx.paths.home, "nowhere.pem")
    expect(await causeOf(world.attempt())).toMatchObject({ kind: "certificate", message: expect.stringContaining("nowhere.pem") })
  })

  test("a relay without TLS 1.3, without the right ALPN or without TLS at all is refused, each with its own words", async () => {
    const world = await relayWorld()
    await tlsRelay(world, { maxVersion: "TLSv1.2" })
    expect(await causeOf(world.attempt())).toMatchObject({ kind: "refused", message: expect.stringContaining("doesn't support TLS 1.3") })
    await tlsRelay(world, { ALPNProtocols: undefined })
    expect(await causeOf(world.attempt())).toMatchObject({ kind: "refused", message: expect.stringContaining("isn't a hortus Relay") })
    point(world, (await listen(createServer((socket) => socket.end("220 mail.example.net ESMTP\r\n")))).port)
    expect(await causeOf(world.attempt())).toMatchObject({ kind: "refused", message: expect.stringContaining("No secure connection") })
  })

  test("a closed port, a connection dropped during the TLS handshake and an unknown name are refused, each with its own words", async () => {
    const world = await relayWorld()
    const { port } = await listen(createServer())
    const { server } = servers.pop()!
    await new Promise((resolve) => server.close(resolve))
    point(world, port)
    expect(await causeOf(world.attempt())).toMatchObject({ kind: "refused", message: expect.stringContaining("ECONNREFUSED") })
    point(world, (await listen(createServer((socket) => socket.destroy()))).port)
    expect(await causeOf(world.attempt())).toMatchObject({ kind: "refused", message: expect.stringContaining("ECONNRESET") })
    vi.spyOn(dns, "lookup").mockImplementation(((_name: string, _options: object, callback: (error: Error) => void) =>
      process.nextTick(callback, Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "ENOTFOUND" }))) as never)
    expect(await causeOf(world.attempt())).toMatchObject({ kind: "refused", message: expect.stringContaining("wasn't found in DNS") })
  })

  test("the relay's name is looked up again for every attempt", async () => {
    const { attempt } = await relayWorld()
    const lookup = vi.spyOn(dns, "lookup")
    await attempt()
    await attempt()
    expect(lookup.mock.calls.map(([name]) => name)).toEqual(["localhost", "localhost"])
  })

  const answer = (status: string, ...headers: string[]) => [`HTTP/1.1 ${status}`, ...headers, "Content-Length: 0", "Connection: close", "", ""].join("\r\n")

  test("an HTTP answer instead of the upgrade is reported with its status and Retry-After", async () => {
    const { relay, attempt } = await relayWorld()
    relay.onUpgrade = () => answer("503 Service Unavailable", "Retry-After: 7")
    expect(await causeOf(attempt())).toMatchObject({ kind: "http_status", status: 503, retryAfterS: 7 })
    relay.onUpgrade = () => answer("429 Too Many Requests", `Retry-After: ${new Date(Date.now() + 3_600_000).toUTCString()}`)
    const dated = (await causeOf(attempt())) as object as { status: number; retryAfterS: number }
    expect(dated.status).toBe(429)
    expect(Math.abs(dated.retryAfterS - 3600)).toBeLessThan(10)
    relay.onUpgrade = () => answer("404 Not Found")
    expect(await causeOf(attempt())).toMatchObject({ kind: "http_status", status: 404, message: expect.stringContaining("address of a hortus Relay") })
    relay.onUpgrade = () => answer("302 Found", "Location: https://localhost:1/")
    expect(await causeOf(attempt())).toMatchObject({ kind: "http_status", status: 302 })
  })

  test("a server that upgrades without selecting hrp.v1 is refused", async () => {
    const { relay, attempt } = await relayWorld()
    relay.onUpgrade = () => "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: x\r\n\r\n"
    expect(await causeOf(attempt())).toMatchObject({ kind: "refused", message: expect.stringContaining("didn't accept the connection") })
  })

  type SilentRelay = { what: string; ms: number; setUp(world: World): unknown; arrived(world: World): unknown }
  const silentRelays: SilentRelay[] = [
    {
      what: "a server that never answers the TLS handshake",
      ms: 20_000,
      setUp: async (world) => point(world, (await listen(createServer())).port),
      arrived: () => servers[0]!.sockets.size > 0,
    },
    {
      what: "a relay that never answers the upgrade",
      ms: 20_000,
      setUp: ({ relay }) => (relay.onUpgrade = () => null),
      arrived: ({ relay }) => relay.upgrades > 0,
    },
    {
      what: "a relay that never sends AUTH_CHALLENGE",
      ms: 10_000,
      setUp: ({ relay }) => (relay.onConnect = () => {}),
      arrived: ({ relay }) => relay.connections.length > 0,
    },
    {
      what: "a relay that never answers HELLO",
      ms: 10_000,
      setUp: ({ relay }) => (relay.onHello = () => {}),
      arrived: ({ relay }) => relay.connections[0]?.hello,
    },
  ]

  test.each(silentRelays)("$what is given up after $ms ms", async ({ ms, setUp, arrived }) => {
    const world = await relayWorld()
    await setUp(world)
    useFakeTime()
    const settled = vi.fn()
    const attempt = world.attempt()
    void attempt.catch(settled)
    await until(() => arrived(world))
    await breather()
    await advance(ms - 1)
    expect(settled).not.toHaveBeenCalled()
    await advance(1)
    expect(await causeOf(attempt)).toMatchObject({ kind: "refused", message: expect.stringMatching(/(longer than 20|within 10) seconds/) })
  })

  test.each(silentRelays)("an attempt that is called off while waiting for $what leaves nothing behind", async ({ setUp, arrived }) => {
    const world = await relayWorld()
    await setUp(world)
    const controller = new AbortController()
    const attempt = world.attempt({ signal: controller.signal })
    await until(() => arrived(world))
    controller.abort(new Error("called off"))
    await expect(attempt).rejects.toThrow("called off")
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0)
    await Promise.all(world.relay.connections.map((connection) => connection.closed))
  })

  test("an attempt can be called off at any moment", async () => {
    const world = await relayWorld()
    for (let turns = 0; turns < 60; turns++) {
      const controller = new AbortController()
      const attempt = world.attempt({ signal: controller.signal })
      const result = attempt.then(
        (connection) => connection.close("drained"),
        (error: Error) => error.message,
      )
      for (let i = 0; i < turns; i++) await new Promise((resolve) => setImmediate(resolve))
      controller.abort(new Error("called off"))
      expect(["called off", expect.objectContaining({ kind: "closed" })]).toContainEqual(await result)
      expect(getEventListeners(controller.signal, "abort")).toHaveLength(0)
    }
    await expect(world.attempt({ signal: AbortSignal.abort(new Error("too late")) })).rejects.toThrow("too late")
  })

  test("a signal that aborts after the connection was set up doesn't end it", async () => {
    const { attempt } = await relayWorld()
    const controller = new AbortController()
    const connection = await attempt({ signal: controller.signal })
    controller.abort()
    expect(connection.closing).toBe(false)
  })
})

describe("an HTTP proxy", () => {
  async function startProxy(options: { refuse?: number; hang?: boolean; tls?: { key: string; cert: string } } = {}) {
    const requests: { target: string; authorization: string | undefined }[] = []
    const proxy = options.tls ? https.createServer(options.tls) : http.createServer()
    const upstreams: Socket[] = []
    proxy.on("connect", (request, socket: Socket) => {
      requests.push({ target: request.url!, authorization: request.headers["proxy-authorization"] })
      if (options.hang) return
      if (options.refuse) return void socket.end(`HTTP/1.1 ${options.refuse} Refused\r\n\r\n`)
      const [, port] = request.url!.split(":")
      const upstream = connect(Number(port), "127.0.0.1", () => {
        socket.write("HTTP/1.1 200 Connection established\r\n\r\n")
        socket.pipe(upstream).pipe(socket)
      })
      upstreams.push(upstream)
      upstream.on("error", () => socket.destroy())
      socket.on("error", () => upstream.destroy())
      socket.on("close", () => upstream.destroy())
    })
    const { port } = await listen(proxy as unknown as Server)
    return { port, requests }
  }

  test("HTTPS_PROXY is used with its credentials, and the handshake still runs end to end with the relay", async () => {
    const { ctx, connect: open } = await relayWorld()
    const { port, requests } = await startProxy()
    vi.stubEnv("HTTPS_PROXY", `http://me:p%40ss@127.0.0.1:${port}`)
    const { connection, peer } = await open()
    await peer.sync()
    expect(requests).toEqual([{ target: ctx.config.relay.endpoint, authorization: `Basic ${Buffer.from("me:p@ss").toString("base64")}` }])
    expect(connection.closing).toBe(false)
  })

  test("NO_PROXY and an empty HTTPS_PROXY lead straight to the relay", async () => {
    const { attempt } = await relayWorld()
    const { port, requests } = await startProxy()
    vi.stubEnv("HTTPS_PROXY", `http://127.0.0.1:${port}`)
    vi.stubEnv("NO_PROXY", "example.com,localhost")
    await attempt()
    vi.stubEnv("NO_PROXY", "example.com")
    vi.stubEnv("HTTPS_PROXY", "")
    await attempt()
    expect(requests).toEqual([])
  })

  test("a proxy that refuses, can't be reached or has an unusable address is named in the reason, without its password", async () => {
    const { attempt } = await relayWorld()
    const { port } = await startProxy({ refuse: 407 })
    vi.stubEnv("HTTPS_PROXY", `http://me:secret@127.0.0.1:${port}`)
    const refused = await causeOf(attempt())
    expect(refused).toMatchObject({ kind: "refused", message: expect.stringMatching(/proxy http:\/\/127\.0\.0\.1:\d+ .*HTTP 407/) })
    vi.stubEnv("HTTPS_PROXY", "http://me:secret@127.0.0.1:1")
    const unreachable = await causeOf(attempt())
    expect(unreachable).toMatchObject({ kind: "refused", message: expect.stringMatching(/proxy .*ECONNREFUSED/) })
    vi.stubEnv("HTTPS_PROXY", "socks5://me:secret@127.0.0.1:1080")
    const unusable = await causeOf(attempt())
    expect(unusable).toMatchObject({ kind: "refused", message: expect.stringContaining("http:// or https://") })
    for (const { message } of [refused, unreachable, unusable]) expect(message).not.toContain("secret")
  })

  test("a proxy password with a stray percent sign is sent as it is", async () => {
    const { attempt } = await relayWorld()
    const { port, requests } = await startProxy()
    vi.stubEnv("HTTPS_PROXY", `http://me:100%@127.0.0.1:${port}`)
    await attempt()
    expect(requests[0]!.authorization).toBe(`Basic ${Buffer.from("me:100%").toString("base64")}`)
  })

  test("an https:// proxy whose certificate the system doesn't trust is named in the reason", async () => {
    const { attempt } = await relayWorld()
    const { port } = await startProxy({ tls: await (await createFakeCa()).issue("localhost") })
    vi.stubEnv("HTTPS_PROXY", `https://localhost:${port}`)
    expect(await causeOf(attempt())).toMatchObject({ kind: "refused", message: expect.stringMatching(/proxy https:\/\/localhost:\d+ .*(CERT|SIGNED|VERIFY)/) })
  })

  test("an attempt that is called off while the proxy is busy leaves nothing behind", async () => {
    const { attempt } = await relayWorld()
    const { port, requests } = await startProxy({ hang: true })
    vi.stubEnv("HTTPS_PROXY", `http://127.0.0.1:${port}`)
    const controller = new AbortController()
    const connection = attempt({ signal: controller.signal })
    await until(() => requests.length === 1)
    controller.abort(new Error("called off"))
    await expect(connection).rejects.toThrow("called off")
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0)
  })
})

describe("messages", () => {
  const PLAN = { plan: "free", max_web_sites: 1, allow_public_sites: true }
  const ACK = { ...PLAN, console_accepted: true, ssh_accepted: true, accepted: [], rejected: [] }
  const CHECKED = { checked_at: "2026-12-17T00:00:00Z" }
  const SUBDOMAIN = { hostname_kind: "subdomain", site_id: "s1", hostname: "blog.demo.hortus.app", status: "active", ...CHECKED }
  const CUSTOM = { hostname_kind: "custom_domain", site_id: "s1", hostname: "mybrand.net", status: "active", ...CHECKED }

  test("the relay's reports reach the client checked, and those that come within a second of others together after it", async () => {
    const { connect: open, messages } = await relayWorld()
    const { peer } = await open()
    peer.control("PLAN_UPDATE", PLAN)
    peer.control("EDGE_TLS_STATUS", SUBDOMAIN)
    peer.control("EDGE_TLS_STATUS", CUSTOM)
    peer.control("PLAN_UPDATE", { ...PLAN, plan: "paid" })
    peer.control("PLAN_UPDATE", { ...PLAN, max_web_sites: 2 })
    peer.control("DRAIN", { reason: "rolling_deploy", grace_s: 60 })
    await until(() => messages.length === 4)
    expect(messages).toMatchObject([
      { type: "SYNC_ROUTES_ACK", body: { revision: 1, console_accepted: true, ssh_accepted: true, accepted: [] } },
      { type: "REPORTS", body: { policy: { plan: "free", max_web_sites: 1, blocked_sni: [] }, statuses: [] } },
      { type: "DRAIN", body: { reason: "rolling_deploy", grace_s: 60 } },
      {
        type: "REPORTS",
        body: { policy: { plan: "free", max_web_sites: 2 }, statuses: [{ hostname_kind: "subdomain" }, { hostname_kind: "custom_domain" }] },
      },
    ])
  })

  test("a message that comes right behind AUTH_OK arrives after openConnection has returned", async () => {
    const { relay, attempt } = await relayWorld()
    relay.onHello = (connection, hello) => {
      connection.tls.cork()
      connection.authenticate(hello)
      connection.control("PLAN_UPDATE", PLAN)
      connection.tls.uncork()
    }
    let returned = false
    const seen: boolean[] = []
    const connection = attempt({ onMessage: () => void seen.push(returned) })
    await connection
    returned = true
    await until(() => seen.length === 1)
    expect(seen).toEqual([true])
  })

  test("an EDGE_TLS_STATUS that is malformed or needs a capability that wasn't negotiated is ignored", async () => {
    const warned = silence()
    const { relay, connect: open, messages } = await relayWorld()
    relay.capabilities = ["tls_alpn01", "l7_public_edge"]
    const { connection, peer } = await open()
    peer.control("EDGE_TLS_STATUS", CUSTOM)
    peer.control("EDGE_TLS_STATUS", { ...SUBDOMAIN, status: "melting" })
    await peer.sync()
    relay.capabilities = ["tls_alpn01"]
    const { peer: plain } = await open({ replacing: connection.connId })
    plain.control("EDGE_TLS_STATUS", SUBDOMAIN)
    await plain.sync()
    expect(messages.map(({ type }) => type)).toEqual(["SYNC_ROUTES_ACK", "SYNC_ROUTES_ACK"])
    expect(warned).toHaveBeenCalledOnce()
    expect(connection.closing).toBe(false)
  })

  test("custom domains in a SYNC_ROUTES_ACK don't count without the capability", async () => {
    const { relay, connect: open, messages } = await relayWorld()
    relay.capabilities = ["tls_alpn01"]
    relay.onRoutes = (peer) => {
      relay.active = peer
      peer.control("SYNC_ROUTES_ACK", { ...ACK, revision: 1, custom_domains: "nonsense" })
    }
    await open()
    await until(() => messages.length === 1)
    expect(messages).toMatchObject([{ type: "SYNC_ROUTES_ACK", body: { custom_domains: [] } }])
  })

  test("only the reply to the latest SYNC_ROUTES counts, once, and only while the daemon waits for it", async () => {
    const { relay, attempt, messages } = await relayWorld()
    relay.onRoutes = () => {}
    const connection = await attempt()
    const [peer] = relay.connections
    const reply = (revision: number) => peer!.control("SYNC_ROUTES_ACK", { ...ACK, revision })
    connection.syncRoutes(routes(3))
    connection.syncRoutes({ ...routes(7), console: { host: "demo.hortus.me", ssh_enabled: false } })
    await until(() => peer!.received.filter(({ type }) => type === "SYNC_ROUTES").length === 2)
    for (const revision of [3, 5, 7, 7]) reply(revision)
    await peer!.sync()
    expect(messages).toMatchObject([{ type: "SYNC_ROUTES_ACK", body: { revision: 7 } }])
    expect(connection).toMatchObject({ routesUnanswered: false, closing: false })
    connection.syncRoutes(routes(8))
    connection.stopWaitingForRoutes()
    await until(() => peer!.received.filter(({ type }) => type === "SYNC_ROUTES").length === 3)
    reply(8)
    await peer!.sync()
    expect(messages).toHaveLength(1)
    reply(9)
    expect(await connection.closed).toMatchObject({ kind: "violation", detail: expect.stringContaining("revision 9") })
  })

  test.each<[string, ControlType, object, string[]]>([
    ["a second AUTH_CHALLENGE", "AUTH_CHALLENGE", {}, []],
    ["a second AUTH_OK", "AUTH_OK", {}, []],
    ["a message only the daemon sends", "SYNC_ROUTES", {}, []],
    ["a request from the relay", "CACHE_PURGE", {}, []],
    ["a reply that needs dns01_wildcard", "ACME_DNS01_ACK", { req_id: "1", ok: true }, ["dns01_wildcard"]],
    ["a reply that needs l7_public_edge", "CACHE_PURGE_ACK", { req_id: "1", ok: true }, ["l7_public_edge"]],
    ["a reply that needs custom_domains", "CUSTOM_DOMAIN_VERIFY_ACK", { req_id: "1", ok: true }, ["custom_domains"]],
    ["a reply without a req_id", "CACHE_PURGE_ACK", { ok: true }, []],
    ["a DRAIN with a grace_s out of range", "DRAIN", { reason: "rolling_deploy", grace_s: 301 }, []],
    ["a PLAN_UPDATE without a required member", "PLAN_UPDATE", { plan: "free" }, []],
    ["a malformed SYNC_ROUTES_ACK", "SYNC_ROUTES_ACK", { revision: 1 }, []],
    ["a malformed GOAWAY", "GOAWAY", { code: 7 }, []],
  ])("%s is a protocol violation", async (_, type, body, missing) => {
    const { relay, connect: open } = await relayWorld()
    relay.capabilities = relay.capabilities.filter((capability) => !missing.includes(capability))
    const { connection, peer } = await open()
    peer.control(type, body)
    expect(await connection.closed).toEqual({
      kind: "violation",
      message: "hortus didn't understand the Relay. Update hortus, and ask the Relay's operator to update the Relay.",
      detail: expect.stringMatching(/.{10}/),
    })
    expect(peer.goaway).toBe("protocol_violation")
    expect(await peer.closed).toBe(1002)
  })

  test("a stream that the relay opens before it was sent any routes is a protocol violation", async () => {
    const { relay, attempt } = await relayWorld()
    const connection = await attempt()
    const prelude = { purpose: "CONSOLE_HTTP", name: "demo.hortus.me", address: "203.0.113.7", port: 1 } as const
    relay.connections[0]!.frame({ type: "STREAM_OPEN", stream: 1, prelude })
    expect(await connection.closed).toMatchObject({ kind: "violation" })
  })

  test("an error in hortus itself closes the connection instead of leaving it half working", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {})
    const { relay, attempt } = await relayWorld()
    const connection = await attempt({
      onMessage: () => {
        throw new Error("disk full")
      },
    })
    relay.connections[0]!.control("PLAN_UPDATE", PLAN)
    expect(await connection.closed).toMatchObject({ kind: "lost", detail: "disk full" })
    expect(logged).toHaveBeenCalledOnce()
  })

  test("a relay that sends more than 4000 statuses within a second breaks the protocol", async () => {
    silence()
    useFakeTime()
    const { relay, attempt } = await relayWorld()
    const counts: number[] = []
    const connection = await attempt({ onMessage: ({ type, body }) => type === "REPORTS" && counts.push(body.statuses.length) })
    const [peer] = relay.connections
    const send = (count: number) => {
      for (let i = 0; i < count; i++) peer!.control("EDGE_TLS_STATUS", SUBDOMAIN)
      return peer!.sync()
    }
    await send(1 + 4000)
    await advance(1000)
    await send(4000)
    await advance(1000)
    expect(counts).toEqual([1, 4000, 4000])
    void send(4001)
    expect(await connection.closed).toMatchObject({ kind: "violation", detail: "it sent more than 4000 EDGE_TLS_STATUS within a second" })
    expect(counts).toHaveLength(3)
  })

  test("an error in hortus itself while it uses reports that waited closes the connection too", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    const { relay, attempt } = await relayWorld()
    let received = 0
    const connection = await attempt({
      onMessage: () => {
        if (++received === 2) throw new Error("disk full")
      },
    })
    for (let i = 0; i < 2; i++) relay.connections[0]!.control("PLAN_UPDATE", PLAN)
    expect(await connection.closed).toMatchObject({ kind: "lost", detail: "disk full" })
  })
})

describe("heartbeats", () => {
  async function timed() {
    const world = await relayWorld()
    useFakeTime()
    world.relay.sendsHeartbeats = false
    const { connection, peer } = await world.connect()
    const beats = () => peer.received.filter(({ type }) => type === "HEARTBEAT")
    const pass = async (ms: number) => {
      await advance(ms)
      if (!connection.closing && peer.socket.readyState === peer.socket.OPEN) await peer.sync()
    }
    return { ...world, connection, peer, beats, pass }
  }

  test("a heartbeat goes out one interval after AUTH_OK and then one interval after each answer", async () => {
    const { beats, pass, relay, peer } = await timed()
    await pass(14_990)
    expect(beats()).toHaveLength(0)
    await pass(10)
    expect(beats()).toHaveLength(1)
    relay.answersHeartbeats = false
    await pass(15_000)
    expect(beats()).toHaveLength(2)
    await pass(30_000)
    expect(beats()).toHaveLength(2)
    peer.control("HEARTBEAT_ACK", { ts: Number(beats()[1]!.body.ts) + 1 })
    await pass(20_000)
    expect(beats()).toHaveLength(2)
    peer.answerHeartbeat(Number(beats()[1]!.body.ts))
    await pass(0)
    await pass(14_990)
    expect(beats()).toHaveLength(2)
    await pass(10)
    expect(beats()).toHaveLength(3)
  })

  test("the round trip is unknown until the first answer, and only that one is announced", async () => {
    const { relay, connect } = await relayWorld()
    useFakeTime()
    relay.sendsHeartbeats = false
    const onFirstRtt = vi.fn()
    const { connection, peer } = await connect({ onFirstRtt })
    relay.answersHeartbeats = false
    const sent = () => peer.received.filter(({ type }) => type === "HEARTBEAT")
    const answerAfter = async (ms: number) => {
      const before = sent().length
      await advance(15_000)
      await until(() => sent().length > before)
      await advance(ms)
      peer.answerHeartbeat(Number(sent().at(-1)!.body.ts))
      await peer.sync()
    }
    expect([connection.nodeId, connection.rttMs]).toEqual(["relay-tyo-01", null])
    await answerAfter(40)
    await until(() => connection.rttMs === 40)
    await answerAfter(70)
    await until(() => connection.rttMs === 70)
    expect(onFirstRtt).toHaveBeenCalledTimes(1)
  })

  test("the connection is lost after three intervals without a single frame, and any frame counts", async () => {
    const { connection, peer, pass, relay, streams } = await timed()
    relay.answersHeartbeats = false
    const visitor = relay.open({ purpose: "CONSOLE_HTTP", name: "demo.hortus.me" })
    await until(() => streams.length === 1)
    for (let i = 0; i < 4; i++) {
      await advance(44_000)
      expect(connection.closing).toBe(false)
      visitor.grant(1)
      await pass(0)
    }
    await advance(44_999)
    expect(connection.closing).toBe(false)
    peer.socket.pause()
    await advance(1)
    expect(await connection.closed).toMatchObject({ kind: "silent", message: expect.stringContaining("45 seconds") })
    expect(streams[0]!.destroyed).toBe(true)
  })

  test("a connection is proven by the answer to a heartbeat sent more than 60 seconds after AUTH_OK", async () => {
    const { connection, pass, relay, beats, peer } = await timed()
    for (let i = 0; i < 4; i++) await pass(15_000)
    await pass(14_000)
    expect(connection.proven).toBe(false)
    relay.answersHeartbeats = false
    await pass(1000)
    const last = beats().at(-1)!
    expect(connection.proven).toBe(false)
    peer.answerHeartbeat(Number(last.body.ts))
    await pass(0)
    expect(connection.proven).toBe(true)
  })

  test("a SYNC_ROUTES is given up on 30 seconds after the answer to the first heartbeat sent after it", async () => {
    const { relay, connection, peer, pass } = await timed()
    await pass(10_000)
    relay.onRoutes = () => {}
    connection.syncRoutes(routes(2))
    await pass(5_000)
    await pass(15_000)
    await pass(14_999)
    expect(connection).toMatchObject({ closing: false, routesUnanswered: true })
    await advance(1)
    expect(await connection.closed).toMatchObject({ kind: "unanswered" })
    expect(peer.goaway).toBe("drained")
  })

  test("a slow uplink, which answers heartbeats late, gives the relay more time for its reply, but at most 5 minutes", async () => {
    const { relay, connection, peer, beats, pass } = await timed()
    relay.answersHeartbeats = false
    relay.onRoutes = () => {}
    connection.syncRoutes(routes(2))
    for (let i = 0; i < 28; i++) await pass(10_000)
    peer.answerHeartbeat(Number(beats().at(-1)!.body.ts))
    await pass(19_999)
    expect(connection.closing).toBe(false)
    await advance(1)
    expect(await connection.closed).toMatchObject({ kind: "unanswered" })
    expect(peer.goaway).toBe("drained")
  })

  test("a reply in time, or no longer waiting for one, keeps the connection", async () => {
    const { relay, connection, peer, pass } = await timed()
    let late!: () => void
    relay.onRoutes = (from, sent) => (late = () => from.apply(sent))
    connection.syncRoutes(routes(2))
    for (let i = 0; i < 2; i++) await pass(15_000)
    await pass(14_000)
    late()
    await pass(0)
    for (let i = 0; i < 40; i++) await pass(15_000)
    connection.syncRoutes(routes(3))
    await peer.sync()
    connection.stopWaitingForRoutes()
    for (let i = 0; i < 40; i++) await pass(15_000)
    expect(connection).toMatchObject({ closing: false, proven: true })
  })

  test("ten heartbeats in one interval are answered, and the eleventh is a protocol violation", async () => {
    const { connection, pass, peer } = await timed()
    for (let i = 0; i < 10; i++) await pass(1000)
    expect(peer.heartbeatsAcked).toBe(10)
    await pass(6000)
    expect(peer.heartbeatsAcked).toBe(11)
    void peer.sync()
    expect(await connection.closed).toMatchObject({ kind: "violation", detail: expect.stringContaining("heartbeats") })
  })

  test("the connection stays up for hours while both sides send their heartbeats", async () => {
    const world = await relayWorld()
    useFakeTime()
    const { connection, peer } = await world.connect()
    for (let i = 0; i < 4 * 60 * 2; i++) {
      await advance(15_000)
      await until(() => peer.received.filter(({ type }) => type === "HEARTBEAT").length === i + 1 && peer.heartbeatsAcked === i + 1)
      await new Promise((resolve) => setImmediate(() => setImmediate(resolve)))
    }
    expect(connection).toMatchObject({ closing: false, proven: true })
  })
})

describe("requests", () => {
  const SET = { target: "console", txt_value: "a".repeat(43) } as const

  async function holding() {
    const world = await relayWorld()
    const held: FakeRequest[] = []
    world.relay.onRequest = (_, request) => void held.push(request)
    return { ...world, held, ...(await world.connect()) }
  }

  test("replies are matched by req_id, in whatever order they arrive", async () => {
    const { connection, peer, held } = await holding()
    const first = purge(connection)
    const second = connection.request("ACME_DNS01_SET", SET)
    const third = purge(connection)
    await until(() => held.length === 3)
    expect(new Set(held.map(({ body }) => body.req_id)).size).toBe(3)
    peer.reply(held[2]!, { ok: true, purged_generation: 3 })
    peer.reply(held[1]!, { ok: true, fqdn: "_acme-challenge.demo.hortus.me", propagated_hint_ms: 5, expires_in_s: 300 })
    peer.reply(held[0]!, { ok: true, purged_generation: 1 })
    expect(await Promise.all([first, second, third])).toMatchObject([{ purged_generation: 1 }, { propagated_hint_ms: 5 }, { purged_generation: 3 }])
  })

  test("the fake relay's usual answers satisfy every kind of request", async () => {
    const { connect: open } = await relayWorld()
    const { connection, peer } = await open()
    const site = { site_id: "s1", subdomain: "shop", visibility: "public", custom_domain: "mybrand.net" } as const
    connection.syncRoutes({ ...routes(2), web_sites: [site] })
    await peer.sync()
    const request = connection.request.bind(connection)
    expect(await request("ACME_DNS01_SET", { ...SET, ttl_s: 60 })).toMatchObject({ fqdn: "_acme-challenge.demo.hortus.me" })
    expect(await request("ACME_DNS01_CLEAR", SET)).toEqual({ ok: true })
    expect(await request("CACHE_PURGE", { site_id: "s1", scope: "prefix", prefixes: ["/img/"] })).toMatchObject({ purged_generation: 1 })
    expect(await request("CUSTOM_DOMAIN_VERIFY", { site_id: "s1", custom_domain: "mybrand.net" })).toMatchObject({ status: "pending_dns" })
  })

  test("a refusal carries the relay's code and words, also in rpc_error", async () => {
    const { connection, peer, held } = await holding()
    const refused = failure(purge(connection))
    const verify = failure(connection.request("CUSTOM_DOMAIN_VERIFY", { site_id: "s1", custom_domain: "mybrand.net" }))
    await until(() => held.length === 2)
    peer.reply(held[0]!, { ok: false, error: "rate_limited", message: "slow down" })
    peer.reply(held[1]!, { ok: false, rpc_error: "brand_new_code" })
    expect(await refused).toMatchObject({
      kind: "refused",
      code: "rate_limited",
      message: "The Relay refused to clear its cached copies. The Relay says: slow down",
    })
    expect(await verify).toMatchObject({ kind: "refused", code: "brand_new_code", message: "The Relay refused to check a custom domain." })
  })

  test("a malformed reply, one of the wrong type and one about another domain fail only that request, and are logged", async () => {
    const warned = silence()
    const { connection, peer, held } = await holding()
    const requests = [failure(purge(connection)), failure(purge(connection))]
    requests.push(failure(connection.request("CUSTOM_DOMAIN_VERIFY", { site_id: "s1", custom_domain: "mybrand.net" })))
    await until(() => held.length === 3)
    peer.reply(held[0]!, { ok: true, purged_generation: "seven" })
    peer.control("ACME_DNS01_CLEAR_ACK", { req_id: held[1]!.body.req_id, ok: true })
    const observed = { a: [], aaaa: [], txt_matched: false, unexpected_ips: [] }
    peer.reply(held[2]!, { ok: true, site_id: "s1", custom_domain: "another.net", status: "pending_dns", observed, checked_at: "2026-12-14T00:00:00Z" })
    for (const request of requests) {
      expect(await request).toMatchObject({
        kind: "malformed",
        code: null,
        message: expect.stringMatching(/^hortus didn't understand the Relay's answer [^_]+$/),
      })
    }
    expect(warned).toHaveBeenCalledTimes(3)
    expect(connection.closing).toBe(false)
  })

  test("replies that nobody waits for are ignored", async () => {
    const { connection, peer, held } = await holding()
    const request = purge(connection)
    await until(() => held.length === 1)
    peer.reply(held[0]!, { ok: true, purged_generation: 1 })
    peer.reply(held[0]!, { ok: "what" })
    peer.control("CACHE_PURGE_ACK", { req_id: "never-used" })
    await request
    await peer.sync()
    expect(connection.closing).toBe(false)
  })

  test("a request fails after 30 seconds, a domain check after 20, and the late reply is ignored", async () => {
    const { connection, peer, held } = await holding()
    useFakeTime()
    const settled: string[] = []
    const slow = failure(purge(connection)).then((error) => (settled.push("purge"), error))
    const verify = failure(connection.request("CUSTOM_DOMAIN_VERIFY", { site_id: "s1", custom_domain: "mybrand.net" })).then(
      (error) => (settled.push("verify"), error),
    )
    await until(() => held.length === 2)
    await advance(19_999)
    expect(settled).toEqual([])
    await advance(1)
    expect(settled).toEqual(["verify"])
    await advance(9_999)
    expect(settled).toEqual(["verify"])
    await advance(1)
    expect(await slow).toMatchObject({ kind: "timeout", message: "The Relay didn't answer in time when hortus asked it to clear its cached copies." })
    expect(await verify).toMatchObject({ kind: "timeout" })
    peer.reply(held[0]!, { ok: true, purged_generation: 1 })
    await peer.sync()
    expect(connection.closing).toBe(false)
  })

  test("at most 64 requests are unanswered, counting the ones given up on until their reply arrives", async () => {
    const { connection, peer, held } = await holding()
    useFakeTime()
    const all = Array.from({ length: 70 }, () => purge(connection))
    const outcomes = Promise.allSettled(all)
    await until(() => held.length === 64)
    await peer.sync()
    expect(held).toHaveLength(64)
    await advance(10_000)
    peer.reply(held[0]!, { ok: true, purged_generation: 1 })
    await until(() => held.length === 65)
    await advance(20_000)
    await peer.sync()
    expect(held).toHaveLength(65)
    for (const request of held.slice(1)) peer.reply(request, { ok: true, purged_generation: 2 })
    await until(() => held.length === 70)
    for (const request of held.slice(65)) peer.reply(request, { ok: true, purged_generation: 3 })
    const results = await outcomes
    expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(7)
    expect(connection.closing).toBe(false)
  })

  test("when the relay leaves 64 requests unanswered, the daemon gives the connection up with drained", async () => {
    const { connection, peer, held } = await holding()
    useFakeTime()
    const all = Array.from({ length: 70 }, () => failure(purge(connection)))
    await until(() => held.length === 64)
    await advance(30_000)
    expect(await connection.closed).toMatchObject({ kind: "unanswered" })
    expect(peer.goaway).toBe("drained")
    const kinds = (await Promise.all(all)).map(({ kind }) => kind)
    expect(kinds.filter((kind) => kind === "timeout")).toHaveLength(64)
    expect(kinds.filter((kind) => kind === "closed")).toHaveLength(6)
  })

  test("requests fail at once when their connection closes, and on one that is closing", async () => {
    const { connection, peer, held } = await holding()
    const waiting = failure(purge(connection))
    await until(() => held.length === 1)
    peer.socket.terminate()
    expect(await waiting).toMatchObject({ kind: "closed" })
    expect(await failure(purge(connection))).toMatchObject({ kind: "closed" })
  })

  test("a request that needs a capability the connection doesn't have is never sent", async () => {
    const { relay, connect: open } = await relayWorld()
    relay.capabilities = ["tls_alpn01"]
    const { connection } = await open()
    expect(() => purge(connection)).toThrow("l7_public_edge")
  })
})

describe("closing", () => {
  test("a shutdown sends GOAWAY, ends the streams and waits for the relay to close", async () => {
    const { relay, connect: open, streams } = await relayWorld()
    const { connection, peer } = await open()
    const visitor = relay.open({ purpose: "CONSOLE_HTTP", name: "demo.hortus.me" })
    await until(() => streams.length === 1)
    expect(await connection.close("daemon_shutdown")).toMatchObject({ kind: "closed", code: "daemon_shutdown" })
    expect(peer.goaway).toBe("daemon_shutdown")
    expect(await peer.closed).toBe(1000)
    expect(streams[0]!.destroyed).toBe(true)
    expect(visitor.isOpen).toBe(false)
  })

  test("after its GOAWAY the daemon sends no more control messages and ignores the relay's", async () => {
    const { relay, connect: open, messages } = await relayWorld()
    relay.answersGoaway = false
    const { connection, peer } = await open()
    await peer.sync()
    messages.length = 0
    const closed = connection.close("drained")
    connection.syncRoutes(routes(2))
    peer.control("HEARTBEAT", { ts: 5 })
    peer.control("DRAIN", { reason: "rolling_deploy", grace_s: 5 })
    peer.control("GOAWAY", { code: "superseded" })
    await until(() => peer.goaway)
    peer.socket.close(1000)
    expect(await closed).toMatchObject({ kind: "closed", code: "drained" })
    expect(messages).toEqual([])
    expect(peer.received.at(-1)).toMatchObject({ type: "GOAWAY" })
  })

  test("a relay that doesn't close after GOAWAY gets 2 seconds, and 2 more to answer the close frame", async () => {
    const { relay, connect: open } = await relayWorld()
    relay.answersGoaway = false
    const { connection, peer } = await open()
    useFakeTime()
    const closed = vi.fn()
    void connection.close("drained").then(closed)
    await until(() => peer.goaway)
    peer.socket.pause()
    await advance(1999)
    expect(closed).not.toHaveBeenCalled()
    await advance(2)
    await new Promise((resolve) => setImmediate(resolve))
    expect(closed).not.toHaveBeenCalled()
    await advance(1998)
    expect(closed).not.toHaveBeenCalled()
    await advance(1)
    await until(() => closed.mock.calls.length === 1)
  })

  test("leaving waits up to 25 seconds for the relay, and only close code 4000 confirms it", async () => {
    const { relay, connect: open } = await relayWorld()
    const { connection } = await open()
    expect(await connection.close("instance_leaving")).toMatchObject({ kind: "left" })
    relay.answersGoaway = false
    const { connection: second, peer } = await open()
    useFakeTime()
    const closed = vi.fn()
    void second.close("instance_leaving").then(closed)
    await until(() => peer.goaway)
    await advance(24_999)
    expect(closed).not.toHaveBeenCalled()
    await advance(1)
    await until(() => closed.mock.calls.length === 1)
    expect(closed).toHaveBeenCalledWith(expect.objectContaining({ kind: "closed", code: "instance_leaving" }))
  })

  test.each([
    ["instance_suspended", 1000],
    ["instance_revoked", 1000],
    ["superseded", 1000],
    ["drained", 1000],
    ["internal_error", 1000],
    ["protocol_violation", 1002],
  ])("a GOAWAY %s from the relay closes the connection at once with code %i", async (code, closeCode) => {
    const { connect: open } = await relayWorld()
    const { connection, peer } = await open()
    peer.end("GOAWAY", { code, message: "because", ...(code === "superseded" && { by_conn_id: "the-other-one" }) })
    expect(await connection.closed).toMatchObject({
      kind: "goaway",
      code,
      byConnId: code === "superseded" ? "the-other-one" : null,
      message: expect.stringMatching(/^[^_()]+ The Relay says: because$/),
      detail: code,
    })
    expect(await peer.closed).toBe(closeCode)
    expect(peer.goaway).toBeNull()
  })

  test("a GOAWAY code that is unknown, or that only the daemon may send, counts as protocol_violation", async () => {
    const { connect: open } = await relayWorld()
    for (const code of ["tea_time", "daemon_shutdown"]) {
      const { connection, peer } = await open()
      peer.end("GOAWAY", { code })
      expect(await connection.closed).toMatchObject({ kind: "goaway", code: "protocol_violation" })
      expect(await peer.closed).toBe(1002)
    }
  })

  test("a connection that ends without GOAWAY is lost, except that close code 1002 reports a violation", async () => {
    const { connect: open } = await relayWorld()
    const end = async (finish: (peer: FakeConnection) => void) => {
      const { connection, peer } = await open()
      finish(peer)
      return connection.closed
    }
    const message = "The connection to the Relay was lost."
    expect(await end((peer) => peer.socket.terminate())).toEqual({ kind: "lost", message, detail: "close code 1006" })
    expect(await end((peer) => peer.socket.close(1000))).toEqual({ kind: "lost", message, detail: "close code 1000" })
    expect(await end((peer) => peer.socket.close(1002))).toMatchObject({ kind: "goaway", code: "protocol_violation" })
  })

  test("a message over 128 KiB is never read, and the WebSocket closes with code 1009 instead of a GOAWAY", async () => {
    const { relay, connect: open } = await relayWorld()
    const { connection, peer } = await open()
    peer.socket.send(Buffer.alloc(128 * 1024 + 1))
    expect(await connection.closed).toMatchObject({ kind: "violation" })
    expect(await peer.closed).toBe(1009)
    expect(relay.violations.splice(0)).toEqual(["the daemon closed the WebSocket with code 1009"])
  })

  test("closing a connection twice keeps the first reason", async () => {
    const { connect: open } = await relayWorld()
    const { connection } = await open()
    const first = connection.close("daemon_shutdown")
    const second = connection.close("instance_leaving")
    expect(await first).toBe(await second)
    expect(await second).toMatchObject({ kind: "closed", code: "daemon_shutdown" })
  })
})
