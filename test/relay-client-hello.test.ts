import { duplexPair, PassThrough } from "node:stream"
import { connect } from "node:tls"
import { expect, test, vi } from "vitest"

import { readClientHello } from "../src/daemon/relay/client-hello.ts"

type Extension = { type: number; data: Buffer }

const u8 = (value: number) => Buffer.from([value])
const u16 = (value: number) => Buffer.from([value >> 8, value & 255])
const bytes = (...parts: (Buffer | string)[]) => Buffer.concat(parts.map((part) => (typeof part === "string" ? Buffer.from(part, "latin1") : part)))
const short = (data: Buffer | string) => bytes(u8(data.length), data)
const long = (data: Buffer) => bytes(u16(data.length), data)

const named = (...names: string[]): Extension => ({ type: 0, data: long(bytes(...names.map((name) => bytes(u8(0), long(Buffer.from(name, "latin1")))))) })
const speaking = (...protocols: string[]): Extension => ({ type: 16, data: long(bytes(...protocols.map(short))) })
const padding = (length: number): Extension => ({ type: 21, data: Buffer.alloc(length) })

function message(...extensions: Extension[]): Buffer {
  const body = bytes(
    u16(0x0303),
    Buffer.alloc(32, 7),
    short(Buffer.alloc(32, 8)),
    long(u16(0x1301)),
    short(u8(0)),
    long(bytes(...extensions.map(({ type, data }) => bytes(u16(type), long(data))))),
  )
  return bytes(u8(1), u8(body.length >> 16), u16(body.length & 0xffff), body)
}
const record = (payload: Buffer, type = 22) => bytes(u8(type), u16(0x0301), long(payload))

async function read(...chunks: Buffer[]) {
  const stream = new PassThrough()
  const hello = readClientHello(stream)
  for (const chunk of chunks) stream.write(chunk)
  stream.end()
  return hello
}

async function realHello(servername: string, ALPNProtocols?: string[]): Promise<Buffer> {
  const [near, far] = duplexPair()
  const socket = connect({ socket: near, servername, ALPNProtocols })
  socket.on("error", () => {})
  const hello = await new Promise<Buffer>((resolve) => far.once("data", resolve))
  socket.destroy()
  return hello
}

const oneByOne = (data: Buffer) => [...data].map(u8)

test("the name and the protocols are read from a real client's message, and the bytes stay in the stream", async () => {
  const hello = await realHello("Demo.Hortus.ME", ["h2", "http/1.1"])
  const stream = new PassThrough()
  stream.write(hello)
  stream.end("more")
  expect(await readClientHello(stream)).toEqual({ name: "demo.hortus.me", protocols: ["h2", "http/1.1"] })
  expect(Buffer.concat(await stream.toArray())).toEqual(bytes(hello, "more"))
  expect(await read(await realHello("demo.hortus.me"))).toEqual({ name: "demo.hortus.me", protocols: null })
})

test("a message split over several records and packets is put together", async () => {
  const hello = (await realHello("demo.hortus.me", ["http/1.1"])).subarray(5)
  const split = [record(hello.subarray(0, 3)), record(hello.subarray(3, 60)), record(hello.subarray(60))]
  const expected = { name: "demo.hortus.me", protocols: ["http/1.1"] }
  expect(await read(...split)).toEqual(expected)
  expect(await read(bytes(...split))).toEqual(expected)
  expect(await read(...oneByOne(bytes(...split)))).toEqual(expected)
  expect(await read(...oneByOne(hello).map((byte) => record(byte)))).toEqual(expected)
})

test("a message split over thousands of records isn't copied again for each of them", async () => {
  const hello = message(named("a.test"), padding(10_000))
  const stream = new PassThrough()
  stream.end(bytes(...oneByOne(hello).map((byte) => record(byte))))
  const join = vi.spyOn(Buffer, "concat")
  expect(await readClientHello(stream)).toEqual({ name: "a.test", protocols: null })
  const copied = join.mock.results.reduce((sum, { value }) => sum + (value as Buffer).length, 0)
  join.mockRestore()
  expect(copied).toBeLessThan(10 * hello.length)
})

test("a message may have 16,384 bytes with its header and no more", async () => {
  const room = 16_384 - message(named("a.test"), padding(0)).length
  expect(await read(record(message(named("a.test"), padding(room))))).toEqual({ name: "a.test", protocols: null })
  const tooLong = message(named("a.test"), padding(room + 1))
  expect(await read(record(tooLong.subarray(0, 100)), record(tooLong.subarray(100)))).toBeNull()
})

test.each([
  ["plain HTTP", Buffer.from("GET / HTTP/1.1\r\nHost: demo.hortus.me\r\n\r\n")],
  ["a TLS alert", record(Buffer.from([2, 47]), 21)],
  ["a record without content", bytes(record(Buffer.alloc(0)), record(message(named("a.test"))))],
  ["a record longer than TLS allows", record(Buffer.alloc(16_385, 1))],
  ["another handshake message", record(bytes(u8(2), message(named("a.test")).subarray(1)))],
  ["no name", record(message(speaking("http/1.1")))],
  ["no extensions", record(bytes(u8(1), u8(0), u16(2 + 32 + 1 + 4 + 2), u16(0x0303), Buffer.alloc(32), short(""), long(u16(0x1301)), short(u8(0))))],
  ["two names", record(message(named("a.test", "b.test")))],
  ["a name of another kind", record(message({ type: 0, data: long(bytes(u8(1), long(Buffer.from("a.test")))) }))],
  ["an empty list of names", record(message({ type: 0, data: u16(0) }))],
  ["a name longer than its list", record(message({ type: 0, data: long(bytes(u8(0), u16(50), "a.test")) }))],
  ["a protocol longer than its list", record(message(named("a.test"), { type: 16, data: long(bytes(u8(9), "http/1.1")) }))],
  ["nothing at all", Buffer.alloc(0)],
])("%s is not accepted", async (_, data) => {
  expect(await read(data)).toBeNull()
})

test("a letter with its highest bit set is not read as the plain letter", async () => {
  expect((await read(record(message(named("\xe4emo.hortus.me")))))!.name).toBe("\xe4emo.hortus.me")
})

test("a message that ends early or is damaged anywhere never throws and never hangs", async () => {
  const hello = record(message(named("demo.hortus.me"), speaking("h2", "http/1.1")))
  for (let i = 0; i < hello.length; i++) {
    expect(await read(hello.subarray(0, i))).toBeNull()
    for (const damage of [0x01, 0x80, 0xff]) {
      const damaged = Buffer.from(hello)
      damaged[i]! ^= damage
      await read(damaged)
    }
  }
})

test("a stream that closes before the message is complete ends the wait", async () => {
  const stream = new PassThrough()
  const hello = readClientHello(stream)
  stream.write(record(message(named("demo.hortus.me"))).subarray(0, 20))
  stream.destroy()
  expect(await hello).toBeNull()
  expect(stream.listenerCount("readable")).toBe(0)
})
