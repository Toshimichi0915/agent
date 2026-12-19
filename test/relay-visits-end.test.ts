import type { Server } from "node:http"
import { duplexPair } from "node:stream"
import { connect, TLSSocket } from "node:tls"
import { queryObjects } from "node:v8"
import { beforeEach, describe, expect, test, vi } from "vitest"

import { serverContext } from "../src/daemon/relay/certificates.ts"
import { RelayStream } from "../src/daemon/relay/tunnel.ts"
import { shellViews } from "../src/daemon/ssh/shells.ts"
import type { FakeStream } from "./fake-relay.ts"
import { addWebSite } from "./helpers.ts"
import { advance, APPS, CONSOLE, until, useFakeTime } from "./relay-helpers.ts"
import { ask, issue, SSH, upgrade, visitorWorld, type Visited, type Visitor } from "./relay-visitors.ts"
import { addKey, fakeShellVms, sshConnect } from "./ssh-helpers.ts"
import { fakeWebVms, freePort, hostedSite, siteInput } from "./web-helpers.ts"

const servers = vi.hoisted((): unknown[] => [])

vi.mock("@hono/node-server", async (importActual) => {
  const actual = await importActual<typeof import("@hono/node-server")>()
  const createAdaptorServer: typeof actual.createAdaptorServer = (options) => {
    const server = actual.createAdaptorServer(options)
    servers.push(server)
    return server
  }
  return { ...actual, createAdaptorServer }
})

beforeEach(() => void servers.splice(0))

const BLOG = `blog.${APPS}`
const SECOND = 1000
const MINUTE = 60 * SECOND
const CONSOLE_VISIT: Visitor = { purpose: "CONSOLE_HTTP", name: CONSOLE }
const SITE_VISIT: Visitor = { purpose: "WEB_HTTP", name: BLOG }
const SSH_VISIT: Visitor = { purpose: "SSH_TLS", name: CONSOLE, tls: SSH }
const STATE = `GET /api/auth/state HTTP/1.1\r\nHost: ${CONSOLE}\r\n\r\n`

const endedByDaemon = (stream: FakeStream) => stream.ended || stream.resetWith !== null

function greeting(servername: string): Promise<Buffer> {
  const [near, far] = duplexPair()
  const socket = connect({ socket: near, servername })
  socket.on("error", () => {})
  return new Promise((resolve) => far.once("data", (hello: Buffer) => (socket.destroy(), resolve(hello))))
}

const holding = `node -e 'const http = require("http"); const server = http.createServer((q, s) => s.write("x")); server.on("upgrade", (q, s) => { s.write("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: " + require("crypto").createHash("sha1").update(q.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64") + "\\r\\n\\r\\n"); s.resume() }); server.listen(Number(process.env.PORT), "127.0.0.1")'`

async function hosting() {
  const w = await visitorWorld()
  fakeWebVms(w.ctx)
  await hostedSite(w.ctx, w.teamWs, w.alice.id, siteInput(await freePort(), { name: "blog", subdomain: "blog", command: holding }))
  return w
}

describe("visitors who are slow", () => {
  test("a handshake that isn't complete after 15 seconds is ended, whatever part of it is missing", async () => {
    const w = await visitorWorld()
    const hello = await greeting(CONSOLE)
    useFakeTime()
    const visits = [Buffer.alloc(0), hello.subarray(0, 3), hello.subarray(0, 200), hello].map((start) => {
      const stream = w.peer.open(CONSOLE_VISIT)
      if (start.length > 0) stream.write(start)
      return stream
    })
    await w.peer.sync()
    await advance(15 * SECOND - 1)
    await w.peer.sync()
    expect(visits.map(({ resetWith }) => resetWith)).toEqual([null, null, null, null])
    await advance(1)
    await until(() => visits.every(endedByDaemon))
    expect(visits.map(({ resetWith }) => resetWith)).toEqual(Array(4).fill("ERR_HANDSHAKE_TIMEOUT"))
  })

  test("a connection whose handshake is complete isn't ended after 15 seconds", async () => {
    const w = await visitorWorld()
    useFakeTime()
    const visitor = w.visit(CONSOLE_VISIT)
    expect((await ask(visitor, { path: "/api/auth/state" })).status).toBe(200)
    await advance(20 * SECOND)
    expect((await ask(visitor, { path: "/api/auth/state" })).status).toBe(200)
  })

  test("a visitor who keeps the stream open after an alert loses it after 10 minutes", async () => {
    const w = await visitorWorld()
    const hello = await greeting("evil.example")
    useFakeTime()
    const stream = w.peer.open(CONSOLE_VISIT)
    stream.resume()
    stream.write(hello)
    await until(() => stream.ended)
    await advance(10 * MINUTE - 1)
    await w.peer.sync()
    expect(stream.resetWith).toBeNull()
    await advance(1)
    await until(() => stream.resetWith)
    expect(stream.resetWith).toBe("ERR_NO_ERROR")
  })

  test("a request head may take 15 seconds and a connection may be idle for 60 seconds", async () => {
    await visitorWorld()
    expect(servers).toHaveLength(1)
    expect(servers[0]).toMatchObject({ headersTimeout: 15_000, keepAliveTimeout: 60_000, keepAliveTimeoutBuffer: 0 })
  })

  test.each([
    ["sends nothing after the handshake", "", ""],
    ["never finishes a request head", "GET / HTTP/1.1\r\nHost: ", "x"],
    ["never finishes the head of a second request", `${STATE}GET / HTTP/1.1\r\nHost: `, "x"],
  ])("a visitor who %s is disconnected", async (_, start, more) => {
    const w = await visitorWorld()
    Object.assign(servers[0] as Server, { headersTimeout: 300 })
    const { socket, stream, outcome } = w.visit(CONSOLE_VISIT)
    expect(await outcome).toBe("secure")
    socket.resume()
    if (start) socket.write(start)
    const trickle = setInterval(() => more && socket.writable && socket.write(more), 50)
    try {
      await until(() => endedByDaemon(stream))
    } finally {
      clearInterval(trickle)
    }
  })

  test("an idle connection is ended, and one with a request in progress is not", async () => {
    const w = await hosting()
    Object.assign(servers[0] as Server, { keepAliveTimeout: 200 })
    const [idle, busy] = [w.visit(CONSOLE_VISIT), w.visit(SITE_VISIT)]
    busy.socket.write(`GET / HTTP/1.1\r\nHost: ${BLOG}\r\n\r\n`)
    busy.socket.resume()
    await until(() => w.ctx.runtime.webStreams.size === 1)
    idle.socket.write(STATE)
    idle.socket.resume()
    await until(() => endedByDaemon(idle.stream))
    await new Promise((resolve) => setTimeout(resolve, 600))
    expect(endedByDaemon(busy.stream)).toBe(false)
  })

  test("an SSH connection that doesn't sign in is ended after 30 seconds", async () => {
    const w = await visitorWorld()
    useFakeTime()
    const { socket, stream } = w.visit(SSH_VISIT)
    await new Promise((resolve) => socket.once("data", resolve))
    socket.resume()
    await advance(30 * SECOND - 1)
    await w.peer.sync()
    expect(endedByDaemon(stream)).toBe(false)
    await advance(1)
    await until(() => endedByDaemon(stream))
    await w.peer.sync()
    vi.clearAllTimers()
  })
})

describe("visitors who misbehave or leave", () => {
  const opening: Record<string, (w: Awaited<ReturnType<typeof hosting>>) => Promise<{ visitor: Visited; inUse: () => number }>> = {
    "an idle Console connection": async (w) => {
      const visitor = w.visit(CONSOLE_VISIT)
      await ask(visitor, { path: "/api/auth/state" })
      return { visitor, inUse: () => 0 }
    },
    "a request in progress": async (w) => {
      const visitor = w.visit(SITE_VISIT)
      visitor.socket.write(`GET / HTTP/1.1\r\nHost: ${BLOG}\r\n\r\n`)
      await new Promise((resolve) => visitor.socket.once("data", resolve))
      return { visitor, inUse: () => w.ctx.runtime.webStreams.size }
    },
    "a WebSocket": async (w) => {
      const visitor = w.visit(SITE_VISIT)
      expect(await upgrade(visitor, "/", { headers: { host: BLOG } }).opened).toBe(101)
      return { visitor, inUse: () => w.ctx.runtime.webStreams.size }
    },
    "an SSH connection that is signing in": async (w) => {
      const visitor = w.visit(SSH_VISIT)
      await new Promise((resolve) => visitor.socket.once("data", resolve))
      return { visitor, inUse: () => 0 }
    },
    "an SSH session": async (w) => {
      fakeShellVms(w.ctx)
      const visitor = w.visit(SSH_VISIT)
      const client = await sshConnect(0, w.teamWs, addKey(w.ctx, w.alice).private, { sock: visitor.socket })
      client.on("error", () => {})
      return { visitor, inUse: () => shellViews(w.ctx, w.alice).flatMap(({ connections }) => connections).length }
    },
  }
  const leaving: Record<string, (visitor: Visited) => void> = {
    "bytes that aren't TLS": ({ stream }) => void stream.write("GET / HTTP/1.1\r\n\r\n"),
    "a damaged TLS record": ({ stream }) => void stream.write(Buffer.concat([Buffer.from([23, 3, 3, 0, 64]), Buffer.alloc(64, 7)])),
    "the end of its stream": ({ stream }) => void stream.end(),
    "a TLS goodbye": ({ socket }) => void socket.end(),
  }

  test.each(Object.keys(opening).flatMap((what) => Object.keys(leaving).map((how) => [what, how] as const)))(
    "%s is closed by %s, even if the visitor never closes its side",
    async (what, how) => {
      const w = await hosting()
      const { visitor, inUse } = await opening[what]!(w)
      visitor.stream.removeAllListeners("end")
      visitor.socket.allowHalfOpen = true
      vi.spyOn(visitor.stream, "reset").mockImplementation(() => {})
      leaving[how]!(visitor)
      await until(() => endedByDaemon(visitor.stream) && inUse() === 0)
    },
  )

  test.each(Object.keys(opening))("%s is closed when the relay resets its stream or is gone", async (what) => {
    const w = await hosting()
    const first = await opening[what]!(w)
    first.visitor.stream.reset()
    await until(() => first.inUse() === 0)
    const second = await opening[what]!(w)
    w.connection.close("daemon_shutdown")
    await until(() => second.inUse() === 0)
  })

  test("nothing is kept in memory after many visits of every kind", async () => {
    const w = await visitorWorld()
    addWebSite(w.ctx, w.teamWs, { subdomain: "shop" })
    const { key, cert } = await issue(BLOG)
    w.ctx.runtime.acmeChallenges.set(BLOG, serverContext(key, cert))
    const hello = await greeting(CONSOLE)
    const partial = [hello.subarray(0, 50), hello, Buffer.from("GET / HTTP/1.1\r\n\r\n")]
    const round = async () => {
      const stalled = partial.map((start) => {
        const stream = w.peer.open(CONSOLE_VISIT)
        stream.write(start)
        return stream
      })
      const done = async (visitor: Visited) => (await visitor.outcome, visitor.socket.destroy())
      await Promise.all([
        ask(w.visit(CONSOLE_VISIT), { path: "/api/auth/state", headers: { connection: "close" } }),
        ask(w.visit({ purpose: "WEB_HTTP", name: `shop.${APPS}` }), { headers: { connection: "close" } }),
        ask(w.visit(CONSOLE_VISIT), { host: "evil.example" }),
        done(w.visit({ purpose: "WEB_HTTP", name: `nope.${APPS}` })),
        done(w.visit({ ...CONSOLE_VISIT, tls: { servername: "evil.example" } })),
        done(w.visit({ purpose: "ACME_TLS", name: BLOG, tls: { ALPNProtocols: ["acme-tls/1"] } })),
        done(w.visit(SSH_VISIT)),
        done(w.visit({ ...SSH_VISIT, tls: { ...SSH, maxVersion: "TLSv1.2" } })),
      ])
      for (const stream of stalled) stream.reset()
    }
    const held = async () => {
      await until(() => [...w.peer.streams.values()].every(({ isOpen }) => !isOpen))
      await w.peer.sync()
      w.peer.streams.clear()
      await new Promise((resolve) => setTimeout(resolve, 50))
      return [TLSSocket, RelayStream].map((kind) => queryObjects(kind, { format: "count" }))
    }
    await round()
    const atFirst = await held()
    for (let i = 0; i < 8; i++) await round()
    expect(await held()).toEqual(atFirst)
  })
})
