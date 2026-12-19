import { createHash, randomBytes } from "node:crypto"
import { once } from "node:events"
import type { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { expect, test, vi } from "vitest"
import type { WebSocket } from "ws"

import { decodeFrame, type Frame } from "../src/daemon/relay/frames.ts"
import { Tunnel, type RelayStream } from "../src/daemon/relay/tunnel.ts"
import type { FakeStream } from "./fake-relay.ts"
import { advance, relayWorld, until, useFakeTime } from "./relay-helpers.ts"

const KIB = 1024
const MIB = 1024 * KIB
const SITE = { purpose: "WEB_HTTP", name: "blog.demo.hortus.app" } as const

const received = (stream: Readable) =>
  new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = []
    stream.on("data", (chunk: Buffer) => chunks.push(chunk))
    stream.on("end", () => resolve(Buffer.concat(chunks)))
    stream.on("error", reject)
  })
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex")

async function world() {
  const base = await relayWorld()
  const { connection, peer } = await base.connect()
  const pair = async (): Promise<[FakeStream, RelayStream]> => {
    const visitor = peer.open(SITE)
    await until(() => base.streams.some((stream) => stream.id === visitor.id))
    return [visitor, base.streams.find((stream) => stream.id === visitor.id)!]
  }
  const sentOn = (stream: { id: number }, type: Frame["type"] = "DATA") => peer.frames.filter((frame) => frame.type === type && frame.stream === stream.id)
  const bytesOn = (stream: { id: number }) => sentOn(stream).reduce((sum, { size }) => sum + size, 0)
  return { ...base, connection, peer, pair, sentOn, bytesOn }
}

function manualTunnel(maxStreams = 512) {
  const sent: Frame[] = []
  const written: (() => void)[] = []
  const streams: RelayStream[] = []
  const socket = { send: (data: Buffer, done?: () => void) => (sent.push(decodeFrame(data)), done && written.push(done)) }
  const tunnel = new Tunnel(socket as unknown as WebSocket, maxStreams, (stream) => void streams.push(stream))
  const open = (stream: number) => {
    tunnel.receive({ type: "STREAM_OPEN", stream, prelude: { ...SITE, address: "203.0.113.7", port: 1 } })
    return streams.at(-1)!
  }
  return { tunnel, sent, written, streams, open }
}

test("several megabytes arrive unchanged in both directions at once, and the stream closes when both sides have ended", async () => {
  const { pair, peer, connection } = await world()
  const [visitor, stream] = await pair()
  const up = randomBytes(5 * MIB)
  const down = randomBytes(5 * MIB)
  const [atVisitor, atDaemon] = await Promise.all([received(visitor), received(stream), visitor.end(up), stream.end(down)])
  expect(digest(atDaemon)).toBe(digest(up))
  expect(digest(atVisitor)).toBe(digest(down))
  await until(() => stream.closed && visitor.closed)
  expect(visitor.isOpen).toBe(false)
  await peer.sync()
  expect(connection.closing).toBe(false)
})

test("a writer that sends nothing is told at once that it was sent", async () => {
  const { open, sent } = manualTunnel()
  const stream = open(1)
  await new Promise((resolve) => stream.write("", resolve))
  expect(sent).toEqual([])
  await new Promise((resolve) => stream.write("ok", resolve))
  expect(sent).toMatchObject([{ type: "DATA", stream: 1 }])
})

test("a stream carries the visitor's address, purpose and name", async () => {
  const { peer, streams } = await world()
  peer.open({ purpose: "SSH_TLS", name: "demo.hortus.me", address: "2001:db8::7", port: 4711 })
  await until(() => streams.length === 1)
  expect(streams[0]!.prelude).toEqual({ purpose: "SSH_TLS", name: "demo.hortus.me", address: "2001:db8::7", port: 4711 })
})

test("the daemon sends only as much as it has credit for, and goes on when it gets more", async () => {
  const { pair, peer, bytesOn } = await world()
  const [visitor, stream] = await pair()
  visitor.grants = false
  stream.write(randomBytes(100 * KIB))
  await until(() => bytesOn(visitor) === 32 * KIB)
  await peer.sync()
  expect(bytesOn(visitor)).toBe(32 * KIB)
  visitor.grant(1000)
  await until(() => bytesOn(visitor) === 32 * KIB + 1000)
  await peer.sync()
  expect(bytesOn(visitor)).toBe(32 * KIB + 1000)
  expect(stream.writableLength).toBeGreaterThan(0)
  visitor.grant(200 * KIB)
  await until(() => bytesOn(visitor) === 100 * KIB && stream.writableLength === 0)
})

test("a writer is held back while its stream has no credit and is told when it can go on", async () => {
  const { pair } = await world()
  const [visitor, stream] = await pair()
  visitor.grants = false
  stream.write(randomBytes(32 * KIB))
  expect(stream.write(randomBytes(256 * KIB))).toBe(false)
  const drained = vi.fn()
  stream.once("drain", drained)
  visitor.grant(100 * KIB)
  await until(() => visitor.readableLength === 132 * KIB)
  expect(drained).not.toHaveBeenCalled()
  visitor.grant(156 * KIB)
  await until(() => drained.mock.calls.length === 1)
})

test("the daemon gives credit only as its consumer takes data", async () => {
  const { pair, peer, sentOn } = await world()
  const [visitor, stream] = await pair()
  visitor.write(randomBytes(MIB))
  await until(() => stream.waiting === 32 * KIB)
  await peer.sync()
  expect(sentOn(visitor, "WINDOW_ADJUST")).toHaveLength(0)
  expect(stream.read(1)).toHaveLength(1)
  await until(() => stream.waiting === 256 * KIB)
  await peer.sync()
  expect(stream.waiting).toBe(256 * KIB)
  expect(visitor.sendCredit).toBe(0)
  stream.resume()
  await until(() => visitor.writableLength === 0)
})

test("data that waits for its consumer doesn't keep other data that arrived with it in memory", async () => {
  const { pair, peer } = await world()
  const [visitor, stream] = await pair()
  const [other] = await pair()
  for (let i = 0; i < 4; i++) {
    visitor.write(Buffer.alloc(5000))
    other.write(Buffer.alloc(5000))
  }
  await peer.sync()
  const kept = new Set([...Array(4)].map(() => stream.read(5000)!.buffer))
  expect([...kept].reduce((sum, { byteLength }) => sum + byteLength, 0)).toBeLessThanOrEqual(2 * 4 * 5000)
})

test.each<[string, (stream: RelayStream, taken: Buffer[]) => void]>([
  ["reads on whenever it can, one piece each time", (stream, taken) => void stream.on("readable", () => taken.push(stream.read() ?? Buffer.alloc(0)))],
  [
    "waits for more bytes than arrive at once",
    (stream, taken) => {
      const take = () => {
        for (let chunk: Buffer | null; (chunk = stream.read(1000));) taken.push(chunk)
      }
      stream.on("readable", take)
    },
  ],
  [
    "pauses after everything it gets",
    (stream, taken) => {
      stream.on("data", (chunk: Buffer) => {
        taken.push(chunk)
        stream.pause()
        setImmediate(() => stream.resume())
      })
    },
  ],
])("a consumer that %s gets small pieces unchanged and then the end", async (_, consume) => {
  const { tunnel, sent, open } = manualTunnel()
  const stream = open(1)
  const taken: Buffer[] = []
  consume(stream, taken)
  const data = randomBytes(100_003)
  let credit = 32 * KIB
  for (let at = 0; at < data.length;) {
    const piece = data.subarray(at, at + 1 + (at % 13))
    credit += sent.splice(0).reduce((sum, frame) => sum + (frame.type === "WINDOW_ADJUST" ? frame.delta : 0), 0)
    if (credit >= piece.length) {
      tunnel.receive({ type: "DATA", stream: 1, data: piece })
      credit -= piece.length
      at += piece.length
    }
    if (credit < 13 || at % 7 === 0) await new Promise((resolve) => setImmediate(resolve))
  }
  tunnel.receive({ type: "EOF", stream: 1 })
  await once(stream, "end")
  expect(Buffer.concat(taken).equals(data)).toBe(true)
  tunnel.close()
})

test("small messages don't each cost a credit frame", async () => {
  const { pair, peer, sentOn } = await world()
  const [visitor, stream] = await pair()
  let count = 0
  stream.on("data", (data: Buffer) => (count += data.length))
  for (let i = 0; i < 500; i++) {
    visitor.write("x")
    await until(() => count === i + 1)
  }
  await peer.sync()
  expect(sentOn(visitor, "WINDOW_ADJUST")).toHaveLength(1)
})

test("a stream whose consumer stopped reading holds up neither other streams nor heartbeats", async () => {
  const { pair, peer } = await world()
  const stalled = await Promise.all(Array.from({ length: 20 }, pair))
  for (const [visitor] of stalled) visitor.write(randomBytes(MIB))
  const [visitor, stream] = await pair()
  const data = randomBytes(5 * MIB)
  visitor.end(data)
  expect(digest(await received(stream))).toBe(digest(data))
  await peer.sync()
  for (const [, unread] of stalled) expect(unread.waiting).toBe(32 * KIB)
})

test("with many streams each is kept at 32 KiB, and the credit beyond that stays under 32 MiB in all", async () => {
  const { peer, streams } = await world()
  const visitors: FakeStream[] = []
  for (let i = 0; i < 512; i++) {
    const visitor = peer.open(SITE)
    visitors.push(visitor)
    visitor.write("x")
    await until(() => streams[i]?.waiting === 1)
    streams[i]!.read()
  }
  await peer.sync()
  const credit = visitors.map((visitor) => visitor.sendCredit)
  expect(Math.min(...credit)).toBe(32 * KIB)
  expect(Math.max(...credit)).toBe(256 * KIB)
  const beyond = credit.reduce((sum, amount) => sum + amount - 32 * KIB, 0)
  expect(beyond).toBeGreaterThan(31 * MIB)
  expect(beyond).toBeLessThanOrEqual(32 * MIB)
  visitors[500]!.write(randomBytes(32 * KIB))
  await until(() => streams[500]!.waiting === 32 * KIB)
  streams[500]!.read(1000)
  await until(() => visitors[500]!.sendCredit === 1000)
  for (const visitor of visitors.slice(0, 400)) visitor.reset()
  await peer.sync()
  streams[500]!.read()
  await until(() => visitors[500]!.sendCredit > 100 * KIB)
})

test("streams with a backlog take turns of at most 16 KiB", async () => {
  const { pair, peer } = await world()
  const pairs = await Promise.all(Array.from({ length: 4 }, pair))
  for (const [visitor, stream] of pairs) {
    visitor.grants = false
    visitor.grant(200 * KIB)
    await peer.sync()
    stream.write(randomBytes(160 * KIB))
  }
  const ids = pairs.map(([visitor]) => visitor.id)
  const data = () => peer.frames.filter(({ type }) => type === "DATA")
  await until(() => data().reduce((sum, { size }) => sum + size, 0) === 4 * 160 * KIB)
  expect(Math.max(...data().map(({ size }) => size))).toBe(16 * KIB)
  expect(ids.every((id) => data().filter(({ stream }) => stream === id).length === 10)).toBe(true)
})

test("DATA waits while 256 KiB are unwritten, streams share what becomes free, and other frames go ahead of it", () => {
  const { tunnel, sent, written, open } = manualTunnel()
  const [first, second] = [open(1), open(3)]
  for (const stream of [1, 3]) tunnel.receive({ type: "WINDOW_ADJUST", stream, delta: 224 * KIB })
  first.write(Buffer.alloc(300 * KIB))
  second.write(Buffer.alloc(300 * KIB))
  const order = () => sent.map((frame) => frame.type !== "CONTROL" && frame.stream)
  expect(order()).toEqual(Array(16).fill(1))
  const third = open(5)
  tunnel.receive({ type: "DATA", stream: 1, data: Buffer.alloc(16 * KIB) })
  first.read()
  third.reset("ERR_NO_ERROR")
  expect(sent.slice(16).map(({ type }) => type)).toEqual(["WINDOW_ADJUST", "RESET"])
  for (const done of written.splice(0, 5)) done()
  expect(order().slice(18)).toEqual([3, 3, 3, 3, 3])
  tunnel.close()
})

test("a stream that got more credit doesn't lose its place in the queue, and one without credit isn't in it", () => {
  const { tunnel, sent, written, open } = manualTunnel()
  const streams = [open(1), open(3), open(5)]
  tunnel.receive({ type: "WINDOW_ADJUST", stream: 1, delta: 224 * KIB })
  streams[0]!.write(Buffer.alloc(400 * KIB))
  streams[1]!.write(Buffer.alloc(40 * KIB))
  streams[2]!.write(Buffer.alloc(8 * KIB))
  tunnel.receive({ type: "WINDOW_ADJUST", stream: 3, delta: 1 })
  sent.length = 0
  while (written.length > 0) written.shift()!()
  expect(sent.map((frame) => frame.type === "DATA" && [frame.stream, frame.data.length])).toEqual([
    [3, 16 * KIB],
    [5, 8 * KIB],
    [3, 16 * KIB],
    [3, 1],
  ])
  tunnel.close()
})

test("a stream that is reset while it waits for its turn sends nothing more", () => {
  const { tunnel, sent, written, open } = manualTunnel()
  const [first, second] = [open(1), open(3)]
  tunnel.receive({ type: "WINDOW_ADJUST", stream: 1, delta: 224 * KIB })
  first.write(Buffer.alloc(256 * KIB))
  second.write(Buffer.alloc(KIB))
  second.reset("ERR_NO_ERROR")
  sent.length = 0
  for (const done of written.splice(0)) done()
  expect(sent).toEqual([])
  tunnel.close()
})

test("no credit is given once a stream has ended on either side", async () => {
  const { tunnel, sent, open } = manualTunnel()
  const [ended, closed] = [open(1), open(3)]
  tunnel.receive({ type: "DATA", stream: 1, data: Buffer.alloc(32 * KIB) })
  tunnel.receive({ type: "EOF", stream: 1 })
  expect(ended.read()).toHaveLength(32 * KIB)
  closed.on("data", () => closed.destroy())
  await new Promise((resolve) => setImmediate(resolve))
  tunnel.receive({ type: "DATA", stream: 3, data: Buffer.alloc(KIB) })
  expect(sent).toEqual([{ type: "EOF", stream: 3 }])
  tunnel.close()
})

test("a heartbeat is answered while a slow uplink still holds megabytes of other data", async () => {
  const { pair, peer } = await world()
  const pairs = await Promise.all(Array.from({ length: 160 }, pair))
  for (const [visitor] of pairs) {
    visitor.grants = false
    visitor.grant(224 * KIB)
  }
  await peer.sync()
  peer.socket.pause()
  for (const [, stream] of pairs) stream.write(randomBytes(256 * KIB))
  const total = 160 * 256 * KIB
  const arrived = () => peer.frames.reduce((sum, { size }) => sum + size, 0)
  const answered = peer.sync()
  await new Promise((resolve) => setTimeout(resolve, 200))
  let before = 0
  void answered.then(() => (before = arrived()))
  peer.socket.resume()
  await answered
  await until(() => arrived() === total)
  expect(before).toBeLessThan(total / 2)
})

test("either side can end first and still receive the rest", async () => {
  const { pair } = await world()
  const [firstVisitor, first] = await pair()
  first.end("goodbye")
  expect(await received(firstVisitor)).toEqual(Buffer.from("goodbye"))
  const late = randomBytes(MIB)
  firstVisitor.end(late)
  expect(digest(await received(first))).toBe(digest(late))
  const [secondVisitor, second] = await pair()
  secondVisitor.end("request")
  expect(await received(second)).toEqual(Buffer.from("request"))
  second.end(late)
  expect(digest(await received(secondVisitor))).toBe(digest(late))
  await until(() => !firstVisitor.isOpen && !secondVisitor.isOpen)
})

test("EOF waits behind the stream's own data", async () => {
  const { pair, peer } = await world()
  const [visitor, stream] = await pair()
  visitor.grants = false
  stream.end(randomBytes(40 * KIB))
  await until(() => visitor.readableLength === 32 * KIB)
  await peer.sync()
  expect(visitor.ended).toBe(false)
  visitor.grant(8 * KIB)
  await until(() => visitor.ended)
  expect(visitor.readableLength).toBe(40 * KIB)
})

test("a reset overtakes the stream's waiting data and discards it", async () => {
  const { pair, peer, bytesOn } = await world()
  const [visitor, stream] = await pair()
  visitor.grants = false
  const failed = new Promise<Error | null | undefined>((resolve) => stream.write(randomBytes(100 * KIB), resolve))
  await until(() => bytesOn(visitor) === 32 * KIB)
  stream.reset("ERR_QUOTA_EXCEEDED")
  await until(() => visitor.resetWith === "ERR_QUOTA_EXCEEDED")
  expect(await failed).toBeInstanceOf(Error)
  expect(stream.destroyed).toBe(true)
  await peer.sync()
  expect(bytesOn(visitor)).toBe(32 * KIB)
})

test("when the relay resets a stream, its waiting data is dropped, its consumer sees an error and nothing more is sent on it", async () => {
  const { pair, peer, bytesOn, connection } = await world()
  const [visitor, stream] = await pair()
  visitor.grants = false
  visitor.write("unread")
  stream.write(randomBytes(100 * KIB))
  await until(() => bytesOn(visitor) === 32 * KIB && stream.waiting === 6)
  const failed = once(stream, "error")
  visitor.reset("ERR_ROUTE_REMOVED")
  expect(((await failed) as [Error])[0].message).toContain("ERR_ROUTE_REMOVED")
  await peer.sync()
  stream.write("late")
  stream.end()
  stream.reset("ERR_NO_ERROR")
  await peer.sync()
  expect(bytesOn(visitor)).toBe(32 * KIB)
  expect(connection.closing).toBe(false)
})

test("an aborted stream that nobody watches doesn't raise an uncaught error", async () => {
  const { pair, peer } = await world()
  const uncaught = vi.fn()
  process.on("uncaughtException", uncaught)
  const [visitor, stream] = await pair()
  visitor.reset()
  await until(() => stream.closed)
  await peer.sync()
  process.off("uncaughtException", uncaught)
  expect(uncaught).not.toHaveBeenCalled()
})

test("frames that were on their way when a stream closed are dropped", async () => {
  const { pair, peer, connection } = await world()
  const [visitor, stream] = await pair()
  stream.reset("ERR_NO_ERROR")
  await until(() => visitor.resetWith)
  const id = visitor.id
  peer.frame({ type: "DATA", stream: id, data: Buffer.alloc(60_000) })
  peer.frame({ type: "WINDOW_ADJUST", stream: id, delta: 262_144 })
  peer.frame({ type: "EOF", stream: id })
  peer.frame({ type: "DATA", stream: id, data: Buffer.alloc(1) })
  peer.frame({ type: "RESET", stream: id, code: "ERR_NO_ERROR" })
  await peer.sync()
  expect(connection.closing).toBe(false)
})

test("credit that arrives after the relay's own EOF still counts", async () => {
  const { pair, peer } = await world()
  const [visitor, stream] = await pair()
  visitor.end()
  await peer.sync()
  const data = randomBytes(MIB)
  stream.end(data)
  expect(digest(await received(visitor))).toBe(digest(data))
})

test("closing a stream cleanly ends it, after which incoming data is dropped without new credit until a reset 10 minutes later", async () => {
  const { pair, peer, sentOn } = await world()
  useFakeTime()
  const [visitor, stream] = await pair()
  stream.write("alert")
  stream.destroy()
  expect(await received(visitor)).toEqual(Buffer.from("alert"))
  visitor.write(randomBytes(40 * KIB))
  await until(() => visitor.sendCredit === 0)
  await peer.sync()
  expect(sentOn(visitor, "WINDOW_ADJUST")).toHaveLength(0)
  for (let minutes = 0; minutes < 10; minutes++) {
    expect(visitor.isOpen).toBe(true)
    for (let i = 0; i < 4; i++) {
      await advance(15_000)
      await peer.sync()
    }
  }
  await until(() => visitor.resetWith === "ERR_NO_ERROR")
  await peer.sync()
})

test("the 10 minutes don't reset a stream that the relay has ended meanwhile", () => {
  useFakeTime()
  const { tunnel, sent, open } = manualTunnel()
  const stream = open(1)
  stream.end()
  expect(vi.getTimerCount()).toBe(1)
  tunnel.receive({ type: "EOF", stream: 1 })
  expect(vi.getTimerCount()).toBe(0)
  expect(sent.map(({ type }) => type)).toEqual(["EOF"])
})

test("a stream is reset after its data has waited for credit for 5 minutes, and any new credit starts the wait again", async () => {
  useFakeTime()
  const { tunnel, sent, open } = manualTunnel()
  const stream = open(1)
  stream.write(Buffer.alloc(32 * KIB))
  expect(vi.getTimerCount()).toBe(0)
  stream.write(Buffer.alloc(KIB))
  await advance(4 * 60_000)
  tunnel.receive({ type: "WINDOW_ADJUST", stream: 1, delta: 10 })
  await advance(5 * 60_000 - 1)
  expect(sent.map(({ type }) => type)).not.toContain("RESET")
  await advance(1)
  expect(sent.at(-1)).toEqual({ type: "RESET", stream: 1, code: "ERR_NO_ERROR" })
  expect(stream.destroyed).toBe(true)
  expect(vi.getTimerCount()).toBe(0)
})

test("a stream whose waiting data was sent, or that has closed, is not timed any more", () => {
  useFakeTime()
  const { tunnel, open } = manualTunnel()
  const [sentOff, closed] = [open(1), open(3)]
  for (const stream of [sentOff, closed]) stream.write(Buffer.alloc(33 * KIB))
  expect(vi.getTimerCount()).toBe(2)
  tunnel.receive({ type: "WINDOW_ADJUST", stream: 1, delta: 32 * KIB })
  expect(vi.getTimerCount()).toBe(1)
  tunnel.receive({ type: "RESET", stream: 3, code: "ERR_NO_ERROR" })
  expect(vi.getTimerCount()).toBe(0)
})

test("closing a stream with an error, or before everything is sent, resets it", async () => {
  const { pair } = await world()
  const [failedVisitor, failed] = await pair()
  failed.destroy(new Error("the app crashed"))
  await until(() => failedVisitor.resetWith === "ERR_NO_ERROR")
  const [unsentVisitor, unsent] = await pair()
  unsentVisitor.grants = false
  unsent.write(randomBytes(100 * KIB))
  unsent.destroy()
  await until(() => unsentVisitor.resetWith === "ERR_NO_ERROR")
  const [endingVisitor, ending] = await pair()
  endingVisitor.grants = false
  ending.end(randomBytes(100 * KIB))
  ending.destroy()
  await until(() => endingVisitor.resetWith === "ERR_NO_ERROR")
})

test("a stream that was already closed cleanly can still be reset with a reason", async () => {
  const { pair } = await world()
  const [visitor, stream] = await pair()
  stream.destroy()
  stream.reset("ERR_EDGE_BAD_GATEWAY")
  await until(() => visitor.resetWith === "ERR_EDGE_BAD_GATEWAY")
})

test("a stream works in a pipeline, which fails when the visitor goes away", async () => {
  const { pair } = await world()
  const [echoVisitor, echo] = await pair()
  const echoed = pipeline(echo, echo)
  const data = randomBytes(2 * MIB)
  echoVisitor.end(data)
  expect(digest(await received(echoVisitor))).toBe(digest(data))
  await echoed
  const [visitor, stream] = await pair()
  const aborted = pipeline(stream, stream)
  visitor.destroy()
  await expect(aborted).rejects.toThrow("ERR_NO_ERROR")
})

test("a stream that can't be handled is reset, and the connection goes on", async () => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {})
  const base = await relayWorld()
  const { connection, peer } = await base.connect({
    onStream: () => {
      throw new Error("bug")
    },
  })
  const visitor = peer.open(SITE)
  await until(() => visitor.resetWith === "ERR_LOCAL_UNAVAILABLE")
  await peer.sync()
  expect(connection.closing).toBe(false)
  expect(logged).toHaveBeenCalledOnce()
  logged.mockRestore()
})

test("a stream stops counting as open as soon as it has ended or been reset on both sides", async () => {
  const base = await relayWorld()
  base.relay.maxConcurrentStreams = 64
  const { connection, peer } = await base.connect()
  const open = async () => {
    const visitor = peer.open(SITE)
    await until(() => base.streams.at(-1)?.id === visitor.id)
    return [visitor, base.streams.at(-1)!] as const
  }
  const pairs: (readonly [FakeStream, RelayStream])[] = []
  for (let i = 0; i < 64; i++) pairs.push(await open())
  expect(() => peer.open(SITE)).toThrow("no stream is free")
  pairs[0]![0].reset()
  await open()
  pairs[1]![1].reset("ERR_NO_ERROR")
  await until(() => !pairs[1]![0].isOpen)
  await open()
  pairs[2]![0].end()
  await once(pairs[2]![1].resume(), "end")
  pairs[2]![1].end()
  await until(() => !pairs[2]![0].isOpen)
  await open()
  pairs[3]![1].end()
  await until(() => pairs[3]![0].ended)
  pairs[3]![0].end()
  await peer.sync()
  await open()
  await peer.sync()
  expect(connection.closing).toBe(false)
})

const breaches: Record<string, (world: { visitor: FakeStream; stream: RelayStream; frame(frame: Frame): void; raw(data: Buffer | string): void }) => void> = {
  "more data than the stream has credit for": ({ frame, visitor }) => frame({ type: "DATA", stream: visitor.id, data: Buffer.alloc(32 * KIB + 1) }),
  "more data than a stream that the daemon has closed still has credit for": ({ frame, stream }) => {
    stream.destroy()
    frame({ type: "DATA", stream: stream.id, data: Buffer.alloc(32 * KIB) })
    frame({ type: "DATA", stream: stream.id, data: Buffer.alloc(1) })
  },
  "data after EOF": ({ frame, visitor }) => {
    frame({ type: "EOF", stream: visitor.id })
    frame({ type: "DATA", stream: visitor.id, data: Buffer.alloc(1) })
  },
  "a second EOF": ({ frame, visitor }) => {
    frame({ type: "EOF", stream: visitor.id })
    frame({ type: "EOF", stream: visitor.id })
  },
  "credit beyond 256 KiB": ({ frame, visitor }) => frame({ type: "WINDOW_ADJUST", stream: visitor.id, delta: 224 * KIB + 1 }),
  "a frame for a stream that was never opened": ({ frame }) => frame({ type: "RESET", stream: 99, code: "ERR_NO_ERROR" }),
  "a stream id that was used before": ({ frame, visitor }) => {
    frame({ type: "RESET", stream: visitor.id, code: "ERR_NO_ERROR" })
    frame({ type: "STREAM_OPEN", stream: visitor.id, prelude: visitor.prelude })
  },
  "a stream with an even id": ({ frame, visitor }) => frame({ type: "STREAM_OPEN", stream: visitor.id + 1, prelude: visitor.prelude }),
  "more streams than agreed": ({ frame, visitor }) => {
    for (let i = 1; i <= 512; i++) frame({ type: "STREAM_OPEN", stream: visitor.id + 2 * i, prelude: visitor.prelude })
  },
  "a text message": ({ raw }) => raw("hello"),
  "an empty message": ({ raw }) => raw(Buffer.alloc(0)),
  "a message over 65,545 bytes": ({ raw }) => raw(Buffer.alloc(65_546, 3)),
}

test.each(Object.entries(breaches))("%s is a protocol violation, which ends the connection and its streams", async (_, breach) => {
  const { pair, peer, connection } = await world()
  const [visitor, stream] = await pair()
  breach({ visitor, stream, frame: (frame) => peer.frame(frame), raw: (data) => peer.socket.send(data) })
  expect(await connection.closed).toMatchObject({ kind: "violation", message: expect.stringContaining("hortus didn't understand the relay") })
  expect(peer.goaway).toBe("protocol_violation")
  expect(await peer.closed).toBe(1002)
  await until(() => stream.closed)
})

test("a message of exactly 65,545 bytes is accepted", async () => {
  const { pair, peer } = await world()
  const [visitor, stream] = await pair()
  visitor.write("x")
  await until(() => stream.waiting === 1)
  stream.read()
  await peer.sync()
  visitor.write(Buffer.alloc(65_536))
  await until(() => stream.waiting === 65_536)
})

test("when the connection closes, its open streams fail and later use of them does no harm", async () => {
  const { pair, peer, connection } = await world()
  const [, stream] = await pair()
  const [, lingering] = await pair()
  lingering.destroy()
  const failed = once(stream, "error")
  peer.socket.terminate()
  expect(((await failed) as [Error])[0].message).toContain("connection to the relay ended")
  expect(await connection.closed).toMatchObject({ kind: "lost" })
  stream.write("late")
  stream.reset("ERR_NO_ERROR")
  lingering.reset("ERR_NO_ERROR")
})
