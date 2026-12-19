import { describe, expect, test } from "vitest"

import { BLOG, edgeWorld, GET, head, OK, refused, statusOf } from "./relay-edge-helpers.ts"
import { advance, until, useFakeTime } from "./relay-helpers.ts"

const POST = (fields: string[], body = "") => head("POST /", fields) + body
const CHUNKED = "Transfer-Encoding: chunked"
const UPGRADE = [
  "GET /socket HTTP/1.1",
  `Host: ${BLOG}`,
  "Connection: Upgrade",
  "Upgrade: websocket",
  "Sec-WebSocket-Version: 13",
  "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
]
const upgrade = (fields: string[] = [], changed: Record<string, string> = {}) =>
  [...UPGRADE.map((line) => changed[line.split(":")[0]!] ?? line).filter(Boolean), ...fields, "", ""].join("\r\n")

const badHeads: Record<string, string> = {
  "Transfer-Encoding and then Content-Length": POST([CHUNKED, "Content-Length: 5"], "0\r\n\r\n"),
  "Content-Length and then Transfer-Encoding": POST(["Content-Length: 5", CHUNKED], "0\r\n\r\n"),
  "two different Content-Lengths": POST(["Content-Length: 5", "Content-Length: 6"], "hello"),
  "two different Content-Lengths in one field": POST(["Content-Length: 5, 6"], "hello"),
  "a Content-Length with a sign": POST(["Content-Length: +5"], "hello"),
  "an empty Content-Length": POST(["Content-Length:"], "hello"),
  "Transfer-Encoding: gzip": POST(["Transfer-Encoding: gzip"], "0\r\n\r\n"),
  "Transfer-Encoding: gzip, chunked": POST(["Transfer-Encoding: gzip, chunked"], "0\r\n\r\n"),
  "Transfer-Encoding: chunked, gzip": POST(["Transfer-Encoding: chunked, gzip"], "0\r\n\r\n"),
  "Transfer-Encoding: xchunked": POST(["Transfer-Encoding: xchunked"], "0\r\n\r\n"),
  "an empty Transfer-Encoding": POST(["Transfer-Encoding:"], "0\r\n\r\n"),
  "gzip and chunked in two fields": POST(["Transfer-Encoding: gzip", CHUNKED], "0\r\n\r\n"),
  "chunked twice": POST([CHUNKED, CHUNKED], "0\r\n\r\n"),
  "a bare LF after the request line": GET.replace("\r\n", "\n"),
  "a bare LF after a field": GET.replace("close\r\n", "close\n"),
  "a bare LF at the end of the head": GET.replace(/\r\n$/, "\n"),
  "a bare CR in a field": GET.replace("close", "close\rX-Other: 1"),
  "a folded field": head("GET /", ["X-Long: one", " two"]),
  "a folded field that starts with a tab": head("GET /", ["X-Long: one", "\ttwo"]),
  "a space before the colon": head("GET /", ["X-Odd : 1"]),
  "a space before the colon of Transfer-Encoding": POST(["Transfer-Encoding : chunked", "Content-Length: 5"], "0\r\n\r\n"),
  "a field without a name": head("GET /", [": 1"]),
  "a field without a colon": head("GET /", ["Odd"]),
  "a NUL byte in a field": head("GET /", ["X-Odd: a\0b"]),
  "a space in the target": head("GET /a b"),
  "an absolute target": head(`GET http://${BLOG}/`),
  "the target of a proxy request": head(`CONNECT ${BLOG}:443`),
  "the target *": head("OPTIONS *"),
  "HTTP/1.0": GET.replace("HTTP/1.1", "HTTP/1.0"),
  "HTTP/2.0": GET.replace("HTTP/1.1", "HTTP/2.0"),
  "HTTP/0.9": GET.replace("HTTP/1.1", "HTTP/0.9"),
  "a request line without a version": "GET /\r\n\r\n",
  "the start of HTTP/2": "PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n",
  "an unknown method": head("STEAL /"),
  "a TLS handshake": "\x16\x03\x01\x02\x00\x01\x00\x01\xfc\x03\x03",
  "a head larger than 64 KiB": head("GET /", Array(70).fill(`X-Long: ${"a".repeat(1000)}`)),
  "Expect: 100-continue": POST(["Expect: 100-continue", "Content-Length: 5"], "hello"),
  "another Expect": POST(["Expect: the-best", "Content-Length: 5"], "hello"),
  "no Connection field": GET.replace("Connection: close\r\n", ""),
  "Connection: keep-alive": GET.replace("close", "keep-alive"),
  "a Connection field that names another field": GET.replace("close", "close, X-Forwarded-For"),
  "two Connection fields": head("GET /", ["Connection: close"]),
  "an upgrade to something other than WebSocket": upgrade([], { Upgrade: "Upgrade: h2c" }),
  "a WebSocket upgrade with a body of known length": upgrade(["Content-Length: 5"]) + "hello",
  "a WebSocket upgrade with a chunked body": upgrade([CHUNKED]) + "0\r\n\r\n",
  "Connection: Upgrade without Upgrade": upgrade([], { Upgrade: "" }),
}

const badBodies: Record<string, string> = {
  "a second request after one without a body": GET + GET,
  "one byte after a request without a body": GET + "x",
  "a body that its request doesn't announce": head("POST /") + "hello",
  "a body longer than its Content-Length": POST(["Content-Length: 5"], "hello!"),
  "a second request after a body": POST(["Content-Length: 5"], `hello${GET}`),
  "a second request after the last chunk": POST([CHUNKED], `5\r\nhello\r\n0\r\n\r\n${GET}`),
  "a body although its Content-Length is 0": POST(["Content-Length: 0"], "hello"),
  "a body shorter than its Content-Length": POST(["Content-Length: 5"], "hell"),
  "a chunked body without its last chunk": POST([CHUNKED], "5\r\nhello\r\n"),
  "a chunk that breaks off": POST([CHUNKED], "5\r\nhe"),
  "a chunk size that isn't a number": POST([CHUNKED], "5g\r\nhello\r\n0\r\n\r\n"),
  "a chunk size that overflows": POST([CHUNKED], "10000000000000005\r\nhello\r\n0\r\n\r\n"),
  "a chunk longer than its size": POST([CHUNKED], "4\r\nhello\r\n0\r\n\r\n"),
  "a bare LF after a chunk size": POST([CHUNKED], "5\nhello\r\n0\r\n\r\n"),
  "a bare LF after a chunk": POST([CHUNKED], "5\r\nhello\n0\r\n\r\n"),
  "bytes after the head of a WebSocket upgrade": upgrade() + "\x81\x00",
}

describe("requests that break the rules", () => {
  test("every malformed request resets its stream without an answer, and the app hears nothing of it", async () => {
    const w = await edgeWorld()
    for (const [what, raw] of Object.entries({ ...badHeads, ...badBodies })) {
      expect(await w.exchange(raw), what).toEqual(refused("ERR_PROTOCOL_VIOLATION"))
    }
    expect(statusOf(await w.exchange(GET))).toBe(200)
    expect(w.app.sockets).toHaveLength(1)
    expect(w.app.heard.match(/HTTP\/1\.1/g)).toHaveLength(1)
  })

  test("a malformed head is refused too when it arrives byte by byte", async () => {
    const w = await edgeWorld()
    for (const [what, raw] of Object.entries(badHeads)) {
      if (raw.length > 10_000) continue
      const stream = w.open()
      for (const byte of Buffer.from(raw, "latin1")) stream.write(Buffer.from([byte]))
      stream.end()
      expect(await w.outcome(stream), what).toEqual(refused("ERR_PROTOCOL_VIOLATION"))
    }
    expect(w.app.heard).toBe("")
  })

  test("a head that breaks off and a stream without a request are refused", async () => {
    const w = await edgeWorld()
    for (const raw of ["GET / HT", GET.slice(0, -2), "\r\n"]) expect(await w.exchange(raw), raw).toEqual(refused("ERR_PROTOCOL_VIOLATION"))
    expect(await w.exchange("")).toEqual(refused("ERR_PROTOCOL_VIOLATION"))
    expect(w.app.heard).toBe("")
  })

  test.each([
    ["ends early", ["Content-Length: 100"], "hel", ""],
    ["ends without its last chunk", [CHUNKED], "3\r\nhel\r\n", ""],
    ["is followed by more", ["Content-Length: 5"], "hello", "GET /admin HTTP/1.1\r\n\r\n"],
    ["has a broken chunk", [CHUNKED], "3\r\nhel\r\n", "nonsense\r\n"],
  ])("when the body of a request that is under way %s, the stream is reset and the app's request is cut off", async (_, fields, start, more) => {
    const w = await edgeWorld()
    w.app.onData = () => {}
    const closed = new Promise<void>((resolve) => {
      w.app.onData = (socket) => void socket.once("close", () => resolve())
    })
    const stream = w.open()
    stream.write(head("POST /", fields) + start)
    await until(() => w.app.heard.includes("hel"))
    stream.end(more)
    expect(await w.outcome(stream)).toEqual(refused("ERR_PROTOCOL_VIOLATION"))
    w.app.sockets[0]!.end()
    await closed
    expect(w.app.heard).not.toContain("/admin")
    expect(w.app.heard).not.toContain("0\r\n\r\n")
  })

  test("a head may take 15 seconds", async () => {
    const w = await edgeWorld()
    useFakeTime()
    const stream = w.open()
    stream.write(GET.slice(0, 20))
    await w.peer.sync()
    await advance(15_000 - 1)
    await w.peer.sync()
    expect(stream.resetWith).toBeNull()
    await advance(1)
    expect(await w.outcome(stream)).toEqual(refused("ERR_PROTOCOL_VIOLATION"))
  })
})

describe("requests that follow them", () => {
  test("a body of known length and a chunked one reach the app as they were sent", async () => {
    const w = await edgeWorld()
    w.app.onData = (socket, text) => /hello$|0\r\n\r\n$/.test(text) && socket.end(OK)
    expect(statusOf(await w.exchange(POST(["Content-Length: 5"], "hello")))).toBe(200)
    expect(w.app.heard).toMatch(/content-length: 5\r\n[^]*\r\n\r\nhello$/i)
    w.app.heard = ""
    expect(statusOf(await w.exchange(POST([CHUNKED], "2\r\nhe\r\n3\r\nllo\r\n0\r\n\r\n")))).toBe(200)
    expect(w.app.heard).toMatch(/transfer-encoding: chunked\r\n/i)
    expect(
      w.app.heard
        .split("\r\n\r\n")
        .slice(1)
        .join("\r\n\r\n")
        .replace(/\d\r\n|\r\n/g, ""),
    ).toBe("hello")
  })

  test("a head with thousands of fields reaches the app whole", async () => {
    const w = await edgeWorld()
    w.app.onData = (socket, text) => text.endsWith("\r\n\r\n") && socket.end(OK)
    expect(statusOf(await w.exchange(head("GET /", [...Array.from({ length: 3000 }, (_, i) => `x-${i}: 1`), "x-last: here"])))).toBe(200)
    expect(w.app.heard).toContain("x-last: here")
  })
})
