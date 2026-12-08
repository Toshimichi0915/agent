import dnsPacket from "dns-packet"
import { afterEach, expect, test } from "vitest"

import { configSchema } from "../src/daemon/config.ts"
import type { DnsTransport } from "../src/daemon/net/dns.ts"
import { buildPolicy } from "../src/daemon/net/firewall.ts"
import { Connections } from "../src/daemon/net/http.ts"
import * as p from "../src/daemon/net/packets.ts"
import { NetStack } from "../src/daemon/net/stack.ts"
import { Guest } from "./netguest.ts"

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn()
})

function setup(transport: DnsTransport) {
  const guest = new Guest()
  const stack = new NetStack(guest.link, {
    policy: () => buildPolicy(configSchema.parse({}).network, new Set(), { allow: "global" }),
    connections: new Connections(),
    transport,
  })
  cleanup.push(() => stack.close())
  return { guest, stack }
}

const framed = (message: Buffer) => Buffer.concat([Buffer.from([message.length >> 8, message.length & 0xff]), message])

function compressedResponse(query: Buffer, records: number): Buffer {
  const header = Buffer.alloc(12)
  query.copy(header, 0, 0, 2)
  header.writeUInt16BE(0x8180, 2)
  header.writeUInt16BE(1, 4)
  header.writeUInt16BE(records + 1, 6)
  const question = query.subarray(12)
  const txt = Buffer.from([0xc0, 0x0c, 0, 16, 0, 1, 0, 0, 0, 60, 0, 2, 1, 0x78])
  const loopback = Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 127, 0, 0, 1])
  return Buffer.concat([header, question, ...Array<Buffer>(records).fill(txt), loopback])
}

test("a DNS-over-TCP answer that grows past 64 KiB when re-encoded does not crash hortusd and still gets a reply", async () => {
  const rejections: unknown[] = []
  const onRejection = (reason: unknown) => rejections.push(reason)
  process.on("unhandledRejection", onRejection)
  cleanup.push(() => process.off("unhandledRejection", onRejection))

  const transport: DnsTransport = async (_server, query) => compressedResponse(query, 4000)
  const { guest } = setup(transport)
  const socket = await guest.connect(p.DNS_IP, 53)
  const name = `${"a".repeat(60)}.${"b".repeat(60)}.${"c".repeat(60)}.example.com`
  await socket.write(framed(dnsPacket.encode({ type: "query", id: 7, flags: dnsPacket.RECURSION_DESIRED, questions: [{ type: "TXT", name }] })))
  await guest.quiet(500)

  expect(rejections).toEqual([])
  expect(socket.received.length).toBeGreaterThan(2)
})

test("a guest that never reads DNS-over-TCP answers can't make hortusd buffer them without limit", async () => {
  const answer = (query: Buffer) => {
    const request = dnsPacket.decode(query)
    return dnsPacket.encode({
      type: "response",
      id: request.id,
      flags: dnsPacket.RECURSION_DESIRED | dnsPacket.RECURSION_AVAILABLE,
      questions: request.questions,
      answers: [{ type: "TXT", name: request.questions![0]!.name, ttl: 60, data: Array<string>(60).fill("x".repeat(250)) }],
    })
  }
  const { guest, stack } = setup(async (_server, query) => answer(query))
  const socket = await guest.connect(p.DNS_IP, 53)
  guest.window = 0
  const queries = Array.from({ length: 1500 }, (_, i) =>
    framed(dnsPacket.encode({ type: "query", id: i, flags: dnsPacket.RECURSION_DESIRED, questions: [{ type: "TXT", name: `q${i}.example.com` }] })),
  )
  await socket.write(Buffer.concat(queries))
  await guest.quiet(1500)

  type Internals = { tcp: Map<string, { pending: Buffer; upstream: { readableLength: number } }> }
  const connection = [...(stack as unknown as Internals).tcp.values()][0]!
  expect(connection.pending.length + connection.upstream.readableLength).toBeLessThan(4 * 1024 * 1024)
})
