import { describe, expect, test } from "vitest"

import { webVmOf } from "../src/daemon/web/sandbox.ts"
import type { FakeStream } from "./fake-relay.ts"
import { addWebSite } from "./helpers.ts"
import { BLOG, edgeWorld, GET, head, OK, refused, statusOf, type Outcome } from "./relay-edge-helpers.ts"
import { advance, APPS, CONSOLE, until, useFakeTime } from "./relay-helpers.ts"
import { VISITOR } from "./relay-visitors.ts"
import { freePort } from "./web-helpers.ts"

type World = Awaited<ReturnType<typeof edgeWorld>>

const BROKEN = "ERR_EDGE_BAD_GATEWAY"
const HTTP = (...fields: string[]) => ["HTTP/1.1 200 OK", ...fields, "", ""].join("\r\n")
const fieldsOf = ({ text }: Outcome) => text.slice(0, text.indexOf("\r\n\r\n")).toLowerCase().split("\r\n").slice(1)
const bodyOf = ({ text }: Outcome) => text.slice(text.indexOf("\r\n\r\n") + 4)
const inUse = (w: World) => w.ctx.runtime.webStreams.size

const change = (w: World, sql: string, ...params: (string | number | null)[]) => w.ctx.db.tx(() => w.ctx.db.run(sql, ...params))

describe("which names are served", () => {
  test("a public site is served, and any other name gets the code that says why not", async () => {
    const w = await edgeWorld()
    addWebSite(w.ctx, w.teamWs, { subdomain: "diary" })
    addWebSite(w.ctx, w.teamWs, { subdomain: "off", visibility: "public", enabled: false })
    addWebSite(w.ctx, w.aliceWs, { subdomain: "orphan", visibility: "public" })
    for (const subdomain of ["banned", "allowed-again"]) addWebSite(w.ctx, w.teamWs, { subdomain, visibility: "public", enabled: false })
    change(w, "UPDATE workspace_web_sites SET last_error = 'relay_blocked_sni' WHERE subdomain IN ('banned', 'allowed-again')")
    change(w, "UPDATE workspace_web_sites SET enabled = 1, visibility = 'private' WHERE subdomain = 'allowed-again'")
    change(w, "UPDATE users SET disabled = 1 WHERE id = ?", w.alice.id)
    change(w, "UPDATE group_members SET is_admin = 1 WHERE user_id = ?", w.bob.id)

    expect(await w.exchange(GET)).toMatchObject({ ended: true, resetWith: null, text: expect.stringContaining("200 OK") })
    const codes = async (names: string[]) => Promise.all(names.map(async (name) => (await w.exchange(head("GET /", [], name), { name })).resetWith))
    expect(await codes([`diary.${APPS}`, `off.${APPS}`, `orphan.${APPS}`, `allowed-again.${APPS}`])).toEqual(Array(4).fill("ERR_ROUTE_REMOVED"))
    expect(await codes([`banned.${APPS}`])).toEqual(["ERR_SITE_BLOCKED"])
    expect(await codes([CONSOLE, APPS, `nope.${APPS}`, `x.${BLOG}`, "blog.evil.example", `blog-${APPS}`])).toEqual(Array(6).fill("ERR_SNI_MISMATCH"))
    w.ctx.config.web.base_domain = null
    expect(await codes([BLOG, CONSOLE])).toEqual(Array(2).fill("ERR_ROUTE_REMOVED"))
    expect(w.app.sockets).toHaveLength(1)
  })

  test("a site that isn't among the 256 the relay is told about is not served", async () => {
    const w = await edgeWorld()
    w.ctx.db.tx(() => {
      for (let i = 0; i < 255; i++) addWebSite(w.ctx, w.teamWs, { subdomain: `old-${i}`, created: "2020-01-01T00:00:00Z" })
    })
    expect(statusOf(await w.exchange(GET))).toBe(200)
    addWebSite(w.ctx, w.teamWs, { subdomain: "one-more", created: "2020-01-01T00:00:00Z" })
    expect(await w.exchange(GET)).toEqual(refused("ERR_ROUTE_REMOVED"))
  })

  test("a request on a connection without the capability for public sites is refused", async () => {
    const w = await edgeWorld()
    ;(w.connection.capabilities as Set<string>).delete("l7_public_edge")
    expect(await w.exchange(GET)).toEqual(refused("ERR_PROTOCOL_VIOLATION"))
    expect(w.app.heard).toBe("")
  })

  test("a site that became private after the stream was opened is not served", async () => {
    const w = await edgeWorld()
    const stream = w.open()
    await w.peer.sync()
    change(w, "UPDATE workspace_web_sites SET visibility = 'private' WHERE id = ?", w.siteId)
    stream.end(GET)
    expect(await w.outcome(stream)).toEqual(refused("ERR_ROUTE_REMOVED"))
    expect(w.app.heard).toBe("")
  })
})

describe("what a request may ask for", () => {
  test("a missing, repeated or other Host gets an answer of its own, and the app hears nothing", async () => {
    const w = await edgeWorld()
    const withHosts = (...hosts: string[]) => head("GET /", hosts, "")
    expect(statusOf(await w.exchange(withHosts()))).toBe(400)
    expect(statusOf(await w.exchange(withHosts(`Host: ${BLOG}`, `Host: ${BLOG}`)))).toBe(400)
    expect(statusOf(await w.exchange(withHosts(`Host: ${BLOG}`, `host: ${CONSOLE}`)))).toBe(400)
    for (const host of [CONSOLE, APPS, `shop.${APPS}`, `${BLOG}.evil.example`, `${BLOG}, ${CONSOLE}`, `user@${BLOG}`, ""]) {
      const refusal = await w.exchange(withHosts(`Host: ${host}`))
      expect(refusal, host).toMatchObject({ ended: true, resetWith: null })
      expect(statusOf(refusal), host).toBe(421)
      expect(refusal.text, host).toMatch(/\r\nTransfer-Encoding: chunked\r\n[^]*\r\n0\r\n\r\n$/)
    }
    expect(w.app.heard).toBe("")
    for (const host of [BLOG.toUpperCase(), `${BLOG}.`, `${BLOG}:443`]) expect(statusOf(await w.exchange(withHosts(`Host: ${host}`))), host).toBe(200)
  })

  test("the sign-in paths are never found, however they are spelled", async () => {
    const w = await edgeWorld()
    const paths = [
      "/__hortus_auth/callback?ticket=x&return_to=/",
      "/__hortus_auth/logout",
      "/__hortus_auth",
      "/__Hortus_AUTH/logout",
      "/%5f%5Fhortus%5fauth/logout",
      "/a/../__hortus_auth/logout",
      "/a/%2e%2E/__hortus_auth/logout",
      "/./__hortus_auth/logout",
      "/\\__hortus_auth\\logout",
      "//evil.example/__hortus_auth/logout",
      "//__hortus_auth/logout",
      "/a/__hortus_auth/logout",
      "/a%2f__hortus_auth%2Flogout",
      "/%zz/__hortus_auth/logout",
    ]
    for (const path of paths) {
      for (const method of ["GET", "POST"]) expect(statusOf(await w.exchange(head(`${method} ${path}`))), `${method} ${path}`).toBe(404)
    }
    expect(w.app.heard).toBe("")
    for (const path of ["/__hortus_authors", "/a?next=/__hortus_auth/", "/%zz", "//", "/%255f_hortus_auth/"]) {
      expect(statusOf(await w.exchange(head(`GET ${path}`))), path).toBe(200)
      expect(w.app.heard).toContain(`GET ${path} HTTP/1.1\r\n`)
    }
  })

  test("the app hears the visitor's address and its own name, and neither forwarding fields nor hortus's cookies", async () => {
    const w = await edgeWorld()
    const fields = ["X-Forwarded-For: 10.0.0.1", "Forwarded: for=10.0.0.1", "X-Real-IP: 10.0.0.1", "Cookie: __Host-hortus-web=secret; theme=dark", "X-Own: 1"]
    await w.exchange(head("GET /page?a=1", fields))
    const heard = w.app.heard.toLowerCase().split("\r\n")
    expect(heard[0]).toBe("get /page?a=1 http/1.1")
    expect(heard).toEqual(
      expect.arrayContaining([`host: ${BLOG}`, `x-forwarded-for: ${VISITOR}`, "x-forwarded-proto: https", "cookie: theme=dark", "x-own: 1"]),
    )
    expect(w.app.heard).not.toMatch(/10\.0\.0\.1|secret/)
  })
})

describe("the answer", () => {
  const answered = async (answer: string, request = GET) => {
    const w = await edgeWorld()
    w.app.onData = (socket) => void socket.end(answer)
    return w.exchange(request)
  }

  test("an answer of known length keeps its length and is followed by the end of the stream", async () => {
    const got = await answered(HTTP("Content-Length: 5", "Connection: keep-alive", "Keep-Alive: timeout=5", "Cache-Control: max-age=60") + "hello")
    expect(got).toMatchObject({ ended: true, resetWith: null })
    expect(bodyOf(got)).toBe("hello")
    expect(fieldsOf(got)).toEqual(expect.arrayContaining(["content-length: 5", "connection: close", "cache-control: max-age=60"]))
    expect(fieldsOf(got).join()).not.toMatch(/keep-alive|private|transfer-encoding/)
  })

  test("a chunked answer is chunked again", async () => {
    const got = await answered(HTTP("Transfer-Encoding: chunked", "Cache-Control: max-age=60") + "5\r\nhello\r\n0\r\n\r\n")
    expect(got).toMatchObject({ ended: true, resetWith: null })
    expect(bodyOf(got)).toBe("5\r\nhello\r\n0\r\n\r\n")
    expect(fieldsOf(got).join()).not.toMatch(/private|content-length/)
  })

  test.each([["HTTP/1.1"], ["HTTP/1.0"]])(
    "an %s answer that only its connection's end delimits is chunked, and the relay is told not to keep it",
    async (version) => {
      const got = await answered(`${version} 200 OK\r\nCache-Control: max-age=60\r\n\r\nhello`)
      expect(got).toMatchObject({ ended: true, resetWith: null })
      expect(bodyOf(got)).toBe("5\r\nhello\r\n0\r\n\r\n")
      expect(fieldsOf(got)).toEqual(expect.arrayContaining(["transfer-encoding: chunked", "cache-control: max-age=60", "cache-control: private"]))
    },
  )

  test.each([
    ["HEAD", HTTP("Content-Length: 5"), head("HEAD /"), "content-length: 5"],
    ["204", "HTTP/1.1 204 No Content\r\n\r\n", GET, null],
    ["304", 'HTTP/1.1 304 Not Modified\r\nETag: "a"\r\n\r\n', GET, 'etag: "a"'],
    ["103 before 200", `HTTP/1.1 103 Early Hints\r\nLink: </a.css>\r\n\r\n${OK}`, GET, "content-length: 2"],
  ])("an answer to or with %s is whole without a body or the hint", async (_, answer, request, field) => {
    const got = await answered(answer, request)
    expect(got).toMatchObject({ ended: true, resetWith: null })
    expect(bodyOf(got)).toBe(answer.endsWith("ok") ? "ok" : "")
    if (field) expect(fieldsOf(got)).toContain(field)
    expect(fieldsOf(got).join()).not.toMatch(/transfer-encoding|private/)
  })

  test("a large answer arrives whole although the app closes its connection long before the relay has read it", async () => {
    const w = await edgeWorld()
    const body = Array.from({ length: 10_000 }, (_, i) => String(i).padStart(10, "0")).join("")
    for (const fields of [[`Content-Length: ${body.length}`], []]) {
      w.app.onData = (socket) => void socket.end(HTTP(...fields) + body)
      const stream = w.open()
      stream.grants = false
      stream.end(GET)
      await until(() => stream.text().length >= 32_768)
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(stream.ended || stream.resetWith).toBeFalsy()
      stream.grants = true
      stream.grant(100_000)
      const got = await w.outcome(stream)
      expect(got).toMatchObject({ ended: true, resetWith: null })
      expect(
        bodyOf(got)
          .replace(/(^|\r\n)[0-9a-f]{1,4}\r\n/g, "")
          .replace(/\r\n$/, "") === body,
      ).toBe(true)
    }
  })
})

describe("an answer that breaks off", () => {
  const starts = {
    "of known length": `${HTTP("Content-Length: 100")}hello`,
    chunked: `${HTTP("Transfer-Encoding: chunked")}5\r\nhello\r\n`,
    "that its connection's end delimits": `${HTTP()}hello`,
  }
  const endings: Record<string, (w: World) => void> = {
    "the app crashes": (w) => void w.app.sockets.at(-1)!.resetAndDestroy(),
    "its sandbox stops": (w) => w.vms[0]!.crash(),
    "its sandbox is turned off": (w) => change(w, "UPDATE workspace_web_sites SET enabled = 0 WHERE id = ?", w.siteId),
    "the site becomes private": (w) => change(w, "UPDATE workspace_web_sites SET visibility = 'private' WHERE id = ?", w.siteId),
  }
  const cases = Object.entries(starts).flatMap(([framing, start]) => Object.keys(endings).map((why) => [framing, why, start] as const))

  test.each(cases)("%s because %s is reset and never ended", async (_, why, start) => {
    const w = await edgeWorld()
    w.app.onData = (socket) => void socket.write(start)
    const stream = w.open()
    stream.end(GET)
    await until(() => stream.text().includes("hello"))
    endings[why]!(w)
    const { ended, resetWith } = await w.outcome(stream)
    expect(ended).toBe(false)
    expect(["ERR_EDGE_BAD_GATEWAY", "ERR_LOCAL_UNAVAILABLE", "ERR_ROUTE_REMOVED"]).toContain(resetWith)
    await until(() => inUse(w) === 0)
  })

  test.each([
    ["stops short of its length", `${HTTP("Content-Length: 100")}hello`],
    ["lacks its last chunk", `${HTTP("Transfer-Encoding: chunked")}5\r\nhello\r\n`],
    ["has a broken chunk", `${HTTP("Transfer-Encoding: chunked")}5\r\nhello\r\nnonsense\r\n`],
  ])("an answer that %s when the app closes its connection is reset", async (_, answer) => {
    const w = await edgeWorld()
    w.app.onData = (socket) => void socket.end(answer)
    expect(await w.exchange(GET)).toMatchObject({ ended: false, resetWith: BROKEN })
  })

  test.each([
    ["nothing", ""],
    ["half a head", "HTTP/1.1 200 OK\r\nContent-Le"],
    ["something other than HTTP", "SSH-2.0-OpenSSH_9.9\r\n"],
    ["both a length and chunks", `${HTTP("Content-Length: 5", "Transfer-Encoding: chunked")}5\r\nhello\r\n0\r\n\r\n`],
    ["two lengths", `${HTTP("Content-Length: 5", "Content-Length: 6")}hello!`],
    ["a status that isn't one", "HTTP/1.1 099 Odd\r\nContent-Length: 0\r\n\r\n"],
    ["a status text with a control character", "HTTP/1.1 200 \x01\r\nContent-Length: 0\r\n\r\n"],
    ["a 101 nobody asked for", "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n"],
  ])("an app that answers with %s leads to a reset without any bytes", async (_, answer) => {
    const w = await edgeWorld()
    w.app.onData = (socket) => void socket.end(answer)
    expect(await w.exchange(GET)).toEqual(refused(BROKEN))
    await until(() => inUse(w) === 0)
  })

  test.each<[string, (w: World, stream: FakeStream) => void]>([
    ["the relay resets the stream", (_, stream) => stream.reset()],
    ["the relay's connection is lost", (w) => w.peer.socket.terminate()],
  ])("when %s, the app's connection is closed and its place is free again", async (_, leave) => {
    const w = await edgeWorld()
    const closed = new Promise<void>((resolve) => {
      w.app.onData = (socket) => {
        socket.once("end", () => resolve(socket.destroy() as never))
        socket.write(`${HTTP("Content-Length: 100")}hello`)
      }
    })
    const stream = w.open()
    stream.end(GET)
    await until(() => stream.text().includes("hello"))
    expect(inUse(w)).toBe(1)
    leave(w, stream)
    await closed
    expect(inUse(w)).toBe(0)
  })
})

describe("limits", () => {
  const POST = (...fields: string[]) => head("POST /", fields)
  const small = (ctx: World["ctx"]) => (ctx.config.web.max_request_body_mb = 1)
  const MB = 1024 * 1024

  test("a body that is announced as too large gets 413 at once, and nothing more of it is read", async () => {
    const w = await edgeWorld(small)
    const stream = w.open()
    stream.write(POST(`Content-Length: ${MB + 1}`))
    const got = await w.outcome(stream)
    expect(statusOf(got)).toBe(413)
    expect(got).toMatchObject({ ended: true, resetWith: null })
    stream.write(Buffer.alloc(300_000))
    await w.peer.sync()
    expect(stream.sendCredit).toBe(0)
    expect(w.app.heard).toBe("")
    stream.reset()
  })

  test("a chunked body that grows too large gets 413 while it is being sent, and the app's request is cut off", async () => {
    const w = await edgeWorld(small)
    w.app.onData = () => {}
    const stream = w.open()
    stream.write(POST("Transfer-Encoding: chunked"))
    const chunk = Buffer.concat([Buffer.from("8000\r\n"), Buffer.alloc(0x8000, "a"), Buffer.from("\r\n")])
    for (let i = 0; i < 40; i++) stream.write(chunk)
    const got = await w.outcome(stream)
    expect(statusOf(got)).toBe(413)
    expect(got).toMatchObject({ ended: true, resetWith: null })
    await until(() => inUse(w) === 0)
    expect(w.app.heard.endsWith("0\r\n\r\n")).toBe(false)
    stream.reset()
  })

  test("the limits for public sites apply to each visitor's address, and reset the stream so that the relay may show an older copy", async () => {
    const w = await edgeWorld(({ config }) => Object.assign(config.web, { public_max_conns_per_ip: 2, max_conns_per_site: 3 }))
    w.app.onData = () => {}
    const from = (address: string) => Object.assign(w.open(BLOG, address)).end(GET)
    for (const address of ["203.0.113.1", "203.0.113.1", "203.0.113.2"]) from(address)
    await until(() => w.app.sockets.length === 3)
    expect(await w.exchange(GET, { address: "203.0.113.1" })).toEqual(refused("ERR_QUOTA_EXCEEDED"))
    expect(await w.exchange(GET, { address: "203.0.113.9" })).toEqual(refused("ERR_QUOTA_EXCEEDED"))
    expect(w.app.sockets).toHaveLength(3)
  })

  test("an address that asks too often is refused, and another one isn't", async () => {
    const w = await edgeWorld(({ config }) => void (config.web.public_rate_limit_rpm = 10))
    for (let i = 0; i < 2; i++) expect(statusOf(await w.exchange(GET))).toBe(200)
    expect(await w.exchange(GET)).toEqual(refused("ERR_QUOTA_EXCEEDED"))
    expect(statusOf(await w.exchange(GET, { address: "203.0.113.9" }))).toBe(200)
  })

  test("an app that is starting, not listening or stopped is reported as unavailable", async () => {
    const w = await edgeWorld()
    const vm = webVmOf(w.ctx, w.teamWs)!
    vm.sites.set(w.siteId, { state: "starting", exitCode: null, signal: null })
    expect(await w.exchange(GET)).toEqual(refused("ERR_LOCAL_UNAVAILABLE"))
    vm.sites.set(w.siteId, { state: "running", exitCode: null, signal: null })
    w.ctx.db.run("UPDATE workspace_web_sites SET port = ? WHERE id = ?", await freePort(), w.siteId)
    expect(await w.exchange(GET)).toEqual(refused("ERR_LOCAL_UNAVAILABLE"))
    vm.status = "stopped"
    expect(await w.exchange(GET)).toEqual(refused("ERR_LOCAL_UNAVAILABLE"))
    expect(w.app.heard).toBe("")
  })

  test("an app that doesn't answer in time, or stops in the middle of an answer, has its stream reset", async () => {
    const w = await edgeWorld(({ config }) => Object.assign(config.web, { request_timeout_s: 20, stream_idle_timeout_s: 40 }))
    w.app.onData = () => {}
    useFakeTime()
    const silent = w.open()
    silent.end(GET)
    await until(() => w.app.sockets.length === 1)
    await advance(20_000)
    expect(await w.outcome(silent)).toEqual(refused(BROKEN))

    w.app.onData = (socket) => void socket.write(`${HTTP("Transfer-Encoding: chunked")}5\r\nhello\r\n`)
    const stuck = w.open()
    stuck.end(GET)
    await until(() => stuck.text().includes("hello"))
    await advance(39_000)
    await w.peer.sync()
    expect(stuck.resetWith).toBeNull()
    await advance(1_000)
    expect(await w.outcome(stuck)).toMatchObject({ ended: false, resetWith: "ERR_LOCAL_UNAVAILABLE" })
  })

  test("a stream ends when its longest time is over, even while it is busy", async () => {
    const w = await edgeWorld(({ config }) => void (config.web.public_max_stream_min = 1))
    w.app.onData = (socket) => void socket.write(`${HTTP("Transfer-Encoding: chunked")}5\r\nhello\r\n`)
    useFakeTime()
    const stream = w.open()
    stream.end(GET)
    await until(() => stream.text().includes("hello"))
    await advance(60_000)
    expect(await w.outcome(stream)).toMatchObject({ ended: false, resetWith: "ERR_LOCAL_UNAVAILABLE" })
  })
})

describe("WebSockets", () => {
  const UPGRADE = [
    "GET /socket HTTP/1.1",
    `Host: ${BLOG}`,
    "Connection: Upgrade",
    "Upgrade: websocket",
    "Sec-WebSocket-Version: 13",
    "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
    "",
    "",
  ].join("\r\n")
  const SWITCHING = [
    "HTTP/1.1 101 Switching Protocols",
    "Connection: Upgrade",
    "Upgrade: websocket",
    "Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=",
    "",
    "",
  ].join("\r\n")

  async function opened({ grants = true } = {}) {
    const w = await edgeWorld()
    w.app.onData = (socket, text) => text.startsWith("GET") && socket.write(SWITCHING)
    const stream = Object.assign(w.open(), { grants })
    stream.write(UPGRADE)
    await until(() => stream.text().endsWith("\r\n\r\n"))
    expect(stream.text()).toMatch(/^HTTP\/1\.1 101 [^]*Upgrade: websocket\r\n/)
    return { ...w, stream, socket: w.app.sockets[0]!, sent: () => stream.text().slice(stream.text().indexOf("\r\n\r\n") + 4) }
  }

  test("after the 101, bytes go both ways", async () => {
    const { app, stream, socket, sent } = await opened()
    stream.write("to the app")
    await until(() => app.heard.endsWith("to the app"))
    socket.write("to the visitor")
    await until(() => sent() === "to the visitor")
    expect(stream.isOpen).toBe(true)
  })

  test("when the visitor's side ends first, what the app still sends arrives before the end", async () => {
    const w = await opened()
    const ended = new Promise<void>((resolve) => w.socket.once("end", resolve))
    w.stream.end("goodbye")
    await ended
    expect(w.app.heard.endsWith("goodbye")).toBe(true)
    w.socket.end("a".repeat(100_000))
    expect(await w.outcome(w.stream)).toMatchObject({ ended: true, resetWith: null })
    expect(w.sent()).toHaveLength(100_000)
    await until(() => inUse(w) === 0)
  })

  test("when the app's side ends first, a slow relay still gets everything before the end", async () => {
    const w = await opened({ grants: false })
    w.socket.end("a".repeat(100_000))
    await until(() => w.sent().length > 30_000)
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(w.stream.ended || w.stream.resetWith).toBeFalsy()
    w.stream.grant(100_000)
    expect(await w.outcome(w.stream)).toMatchObject({ ended: true, resetWith: null })
    expect(w.sent()).toHaveLength(100_000)
    await until(() => inUse(w) === 0)
  })

  test.each<[string, (w: Awaited<ReturnType<typeof opened>>) => void]>([
    ["the app crashes", (w) => void w.socket.resetAndDestroy()],
    ["its sandbox stops", (w) => w.vms[0]!.crash()],
    ["the site becomes private", (w) => change(w, "UPDATE workspace_web_sites SET visibility = 'private' WHERE id = ?", w.siteId)],
  ])("a WebSocket is reset when %s", async (_, end) => {
    const w = await opened()
    end(w)
    expect(await w.outcome(w.stream)).toMatchObject({ ended: false, resetWith: expect.stringMatching(/BAD_GATEWAY|UNAVAILABLE|ROUTE_REMOVED/) })
    await until(() => inUse(w) === 0)
  })

  test("a visitor who leaves closes the app's side", async () => {
    const w = await opened()
    const closed = new Promise<void>((resolve) => w.socket.once("end", resolve))
    w.stream.reset()
    await closed
    await until(() => inUse(w) === 0)
  })

  test("bytes that arrive before the 101 are refused, and the app never hears them", async () => {
    const w = await edgeWorld()
    w.app.onData = () => {}
    const stream = w.open()
    stream.write(UPGRADE)
    await until(() => w.app.sockets.length === 1)
    stream.write("too early")
    await w.peer.sync()
    w.app.sockets[0]!.write(SWITCHING)
    expect(await w.outcome(stream)).toEqual(refused("ERR_PROTOCOL_VIOLATION"))
    expect(w.app.heard).not.toContain("too early")
    await until(() => inUse(w) === 0)
  })

  test.each([
    ["of known length", "HTTP/1.1 403 Forbidden\r\nContent-Length: 2\r\n\r\nno", "no"],
    ["that its connection's end delimits", "HTTP/1.1 200 OK\r\n\r\nno", "2\r\nno\r\n0\r\n\r\n"],
  ])("an answer other than 101 %s is framed and ends the stream", async (_, answer, body) => {
    const w = await edgeWorld()
    w.app.onData = (socket) => void socket.end(answer)
    const stream = w.open()
    stream.write(UPGRADE)
    const got = await w.outcome(stream)
    expect(got).toMatchObject({ ended: true, resetWith: null })
    expect(bodyOf(got)).toBe(body)
    expect(fieldsOf(got)).toContain("connection: close")
    await until(() => inUse(w) === 0)
    stream.end()
    await until(() => !stream.isOpen)
  })

  test.each([
    ["breaks off", "HTTP/1.1 403 Forbidden\r\nContent-Length: 9\r\n\r\nno", BROKEN, true],
    ["is missing", "", BROKEN, false],
    ["switches to something else", "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: h2c\r\n\r\n", BROKEN, false],
  ])("an answer to a WebSocket request that %s leads to a reset", async (_, answer, resetWith, started) => {
    const w = await edgeWorld()
    w.app.onData = (socket) => void socket.end(answer)
    const stream = w.open()
    stream.write(UPGRADE)
    const got = await w.outcome(stream)
    expect(got).toMatchObject({ ended: false, resetWith })
    expect(got.text !== "").toBe(started)
    await until(() => inUse(w) === 0)
  })

  test("a WebSocket request with a wrong key, host or path gets an answer of its own", async () => {
    const w = await edgeWorld()
    const statuses = [
      UPGRADE.replace("ZQ==", ""),
      UPGRADE.replace("GET", "POST"),
      UPGRADE.replace(BLOG, CONSOLE),
      UPGRADE.replace("/socket", "/__hortus_auth/x"),
    ]
    const got = await Promise.all(
      statuses.map((raw) => {
        const stream = w.open()
        stream.write(raw)
        return w.outcome(stream)
      }),
    )
    expect(got.map(statusOf)).toEqual([400, 400, 421, 404])
    expect(got.every(({ ended }) => ended)).toBe(true)
    expect(w.app.heard).toBe("")
  })
})
