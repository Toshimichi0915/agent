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

const framed = (message: Buffer) => Buffer.concat([Buffer.from([message.length >> 8, message.length & 0xff]), message])
const query = (id: number) =>
  framed(dnsPacket.encode({ type: "query", id, flags: dnsPacket.RECURSION_DESIRED, questions: [{ type: "A", name: "example.com" }] }))

// The DNS-over-TCP stream calls a write's callback only after every answer is pushed. When the
// connection closes while an answer is still being looked up, the push lands on a destroyed
// stream, returns false, and the stream waits forever for a read: the write callback that takes
// the bytes off NetStack.outgoingBytes never runs. Each such connection leaks the size of the
// segment that carried the query (up to ~64 KiB), so after a few hundred of them the VM's
// 32 MiB upload budget is used up for good and every TCP connection is held to a 32 KiB window.
test("closing a DNS-over-TCP connection while its query is being answered gives back the bytes counted towards the upload budget", async () => {
  const transport: DnsTransport = async (_server, raw) => {
    await new Promise((resolve) => setTimeout(resolve, 100))
    const request = dnsPacket.decode(raw)
    return dnsPacket.encode({
      type: "response",
      id: request.id,
      flags: dnsPacket.RECURSION_DESIRED,
      questions: request.questions,
      answers: [{ type: "A", name: "example.com", data: "93.184.216.34" }],
    })
  }
  const guest = new Guest()
  const stack = new NetStack(guest.link, {
    policy: () => buildPolicy(configSchema.parse({}).network, new Set(), { allow: "global" }),
    connections: new Connections(),
    transport,
  })
  cleanup.push(() => stack.close())

  const padding = Buffer.alloc(60_000)
  const payload = Buffer.concat([query(1), padding])
  for (let i = 0; i < 20; i++) {
    const socket = await guest.connect(p.DNS_IP, 53)
    socket.raw(p.ACK | p.PSH, payload, socket.sequence)
    await guest.quiet(5)
    socket.rst()
  }
  await guest.quiet(400)

  expect(stack.outgoingBytes).toBe(0)
})

test("a guest that leaks the upload budget through DNS-over-TCP does not leave every later connection with a 32 KiB window", { timeout: 60_000 }, async () => {
  const transport: DnsTransport = async (_server, raw) => {
    await new Promise((resolve) => setTimeout(resolve, 50))
    const request = dnsPacket.decode(raw)
    return dnsPacket.encode({ type: "response", id: request.id, flags: dnsPacket.RECURSION_DESIRED, questions: request.questions, answers: [] })
  }
  const guest = new Guest()
  const stack = new NetStack(guest.link, {
    policy: () => buildPolicy(configSchema.parse({}).network, new Set(), { allow: "global" }),
    connections: new Connections(),
    transport,
  })
  cleanup.push(() => stack.close())

  const payload = Buffer.concat([query(1), Buffer.alloc(60_000)])
  for (let i = 0; i < 600; i++) {
    const socket = await guest.connect(p.DNS_IP, 53)
    socket.raw(p.ACK | p.PSH, payload, socket.sequence)
    await guest.quiet(1)
    socket.rst()
  }
  await guest.quiet(300)

  const fresh = await guest.connect(p.DNS_IP, 53)
  await fresh.write(query(2))
  await guest.until(() => fresh.received.length > 0)
  expect((fresh as unknown as { peerWindow: number }).peerWindow).toBeGreaterThan(64 * 1024)
})
