import { createServer, type AddressInfo, type Socket } from "node:net"
import type { Duplex } from "node:stream"
import { afterEach, expect, test } from "vitest"

import { configSchema } from "../src/daemon/config.ts"
import { buildPolicy } from "../src/daemon/net/firewall.ts"
import { Connections } from "../src/daemon/net/http.ts"
import * as p from "../src/daemon/net/packets.ts"
import { NetStack } from "../src/daemon/net/stack.ts"
import { Guest } from "./netguest.ts"

const cleanup: (() => void)[] = []
afterEach(() => {
  for (const fn of cleanup.splice(0)) fn()
})

test("a guest advertising a 1-byte MSS can't make hortusd queue tens of bytes per byte of upstream data", { timeout: 30_000 }, async () => {
  const payload = Buffer.alloc(256 * 1024, 0x61)
  const sockets: Socket[] = []
  const server = createServer((socket) => {
    sockets.push(socket)
    socket.on("error", () => {})
    socket.write(payload)
  })
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  cleanup.push(() => {
    for (const socket of sockets) socket.destroy()
    server.close()
  })

  const guest = new Guest()
  const stack = new NetStack(guest.link, {
    policy: () => buildPolicy(configSchema.parse({}).network, new Set(), { allow: "global" }),
    connections: new Connections(),
    route: () => ({ host: "127.0.0.1", port: (server.address() as AddressInfo).port }),
  })
  cleanup.push(() => stack.close())

  const ip = "93.184.216.34"
  const segment = (flags: number, seq: number, ack: number, extra: Partial<p.Tcp> = {}) =>
    guest.sendIp(p.tcp(p.GUEST_IP, ip, { srcPort: 41000, dstPort: 443, seq, ack, flags, window: 0xffff, data: Buffer.alloc(0), ...extra }))

  segment(p.SYN, 1000, 0, { mss: 1, windowScale: 14 })
  await guest.until(() => guest.strayTcp.some((s) => (s.flags & (p.SYN | p.ACK)) === (p.SYN | p.ACK)))
  const synAck = guest.strayTcp.find((s) => s.flags & p.SYN)!
  const wire = (guest as unknown as { wire: Duplex }).wire
  wire.pause()
  segment(p.ACK, 1001, (synAck.seq + 1) >>> 0)

  await guest.quiet(1500)
  const queued = guest.link.writableLength + wire.readableLength
  expect(queued).toBeLessThan(8 * payload.length)
})
