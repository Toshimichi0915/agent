import { createServer, type AddressInfo, type Socket } from "node:net"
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

function setup(port: number, transport?: DnsTransport) {
  const guest = new Guest()
  const stack = new NetStack(guest.link, {
    policy: () => buildPolicy(configSchema.parse({}).network, new Set(), { allow: "global" }),
    connections: new Connections(),
    transport,
    route: () => ({ host: "127.0.0.1", port }),
  })
  cleanup.push(() => stack.close())
  return { guest, stack }
}

test("a guest that ignores the advertised window can't make hortusd buffer unbounded upload data", async () => {
  const sockets: Socket[] = []
  const server = createServer((socket) => {
    sockets.push(socket)
    socket.on("error", () => {})
    socket.pause()
  })
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  cleanup.push(() => {
    for (const socket of sockets) socket.destroy()
    server.close()
  })
  const { guest, stack } = setup((server.address() as AddressInfo).port)
  const socket = await guest.connect("93.184.216.34", 443)

  const segment = Buffer.alloc(1460, 0x61)
  let seq = socket.sequence
  for (let i = 0; i < (24 * 1024 * 1024) / segment.length; i++) {
    socket.raw(p.ACK | p.PSH, segment, seq)
    seq = (seq + segment.length) >>> 0
  }
  await guest.quiet(500)

  const connection = [...(stack as unknown as { tcp: Map<string, { upstream: Socket }> }).tcp.values()][0]!
  expect(connection.upstream.writableLength).toBeLessThan(4 * 1024 * 1024)
})

test("a guest flooding the DNS proxy can't open an unbounded number of upstream lookups", async () => {
  let inFlight = 0
  const transport: DnsTransport = () => {
    inFlight++
    return new Promise(() => {})
  }
  const { guest } = setup(1, transport)
  for (let i = 0; i < 3000; i++) {
    const query = dnsPacket.encode({ type: "query", id: i, flags: dnsPacket.RECURSION_DESIRED, questions: [{ type: "A", name: `n${i}.example.com` }] })
    guest.udp(p.DNS_IP, 53, query, 10000 + i)
  }
  await guest.quiet(500)
  expect(inFlight).toBeLessThanOrEqual(256)
})
