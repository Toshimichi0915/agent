import { createHash, randomBytes } from "node:crypto"
import { createSocket } from "node:dgram"
import { createServer, type AddressInfo, type Server, type Socket } from "node:net"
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

const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex")

function listen(onConnection: (socket: Socket) => void): Promise<{ port: number; server: Server; sockets: Socket[] }> {
  const sockets: Socket[] = []
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.push(socket)
    socket.on("error", () => {})
    onConnection(socket)
  })
  cleanup.push(() => {
    for (const socket of sockets) socket.destroy()
    server.close()
  })
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ port: (server.address() as AddressInfo).port, server, sockets })))
}

function setup(routes: Record<string, number> = {}, network: object = {}, transport?: DnsTransport) {
  const state = { network: configSchema.parse({ network }).network }
  const guest = new Guest()
  const connections = new Connections()
  const dialled: string[] = []
  const stack = new NetStack(guest.link, {
    policy: () => buildPolicy(state.network, new Set(["198.18.0.1"]), { allow: "global" }),
    connections,
    transport,
    route: (ip, port) => {
      dialled.push(`${ip}:${port}`)
      return { host: "127.0.0.1", port: routes[`${ip}:${port}`] ?? 1 }
    },
  })
  cleanup.push(() => stack.close())
  return { guest, connections, dialled, state, stack }
}

test("ARP is answered for the gateway and the DNS proxy only", async () => {
  const { guest } = setup()
  guest.arp(p.GATEWAY_IP)
  guest.arp(p.DNS_IP)
  guest.arp("10.0.2.99")
  await guest.until(() => guest.frames.length === 2)
  await guest.quiet(50)
  expect(guest.frames.map((f) => p.parseArp(f.payload)!)).toMatchObject([
    { operation: 2, senderIp: p.GATEWAY_IP, senderMac: p.GATEWAY_MAC },
    { operation: 2, senderIp: p.DNS_IP, senderMac: p.GATEWAY_MAC },
  ])
})

test("a TCP connection to a public address relays data both ways and closes cleanly", async () => {
  const echo = await listen((socket) => {
    socket.on("data", (data) => socket.write(data.toString().toUpperCase()))
    socket.on("end", () => socket.end("bye"))
  })
  const { guest, dialled, connections } = setup({ "93.184.216.34:443": echo.port })
  const socket = await guest.connect("93.184.216.34", 443)
  expect(dialled).toEqual(["93.184.216.34:443"])
  expect(connections.size).toBe(1)
  await socket.write(Buffer.from("hello"))
  await guest.until(() => socket.received.toString() === "HELLO")
  socket.fin()
  await guest.until(() => socket.remoteClosed)
  expect(socket.received.toString()).toBe("HELLObye")
  await guest.quiet(50)
  expect(connections.size).toBe(0)
  expect(socket.reset).toBe(false)
})

test("the server closing first is passed on as a FIN, and the guest can still finish sending", async () => {
  let fromGuest = ""
  const server = await listen((socket) => {
    socket.end("greeting")
    socket.on("data", (d) => (fromGuest += d))
  })
  const { guest, connections } = setup({ "93.184.216.34:25": server.port })
  const socket = await guest.connect("93.184.216.34", 25)
  await guest.until(() => socket.remoteClosed)
  expect(socket.received.toString()).toBe("greeting")
  await socket.write(Buffer.from("late data"))
  socket.fin()
  await guest.until(() => connections.size === 0)
  await guest.quiet(50)
  expect(fromGuest).toBe("late data")
  expect(socket.reset).toBe(false)
})

test("destinations the firewall forbids are reset without any host connection", async () => {
  const { guest, dialled } = setup({}, { egress_deny_cidrs: ["151.101.0.0/16"] })
  for (const [ip, port] of [
    ["10.1.2.3", 443],
    ["192.168.1.1", 80],
    ["127.0.0.1", 80],
    ["169.254.169.254", 80],
    ["198.18.0.1", 22],
    ["8.8.8.8", 53],
    ["151.101.1.1", 443],
    [p.GATEWAY_IP, 22],
    [p.DNS_IP, 80],
  ] as const)
    await expect(guest.connect(ip, port), `${ip}:${port}`).rejects.toThrow("refused")
  expect(dialled).toEqual([])
})

test("a refused or unreachable host connection resets the guest", async () => {
  const { guest, connections } = setup({})
  await expect(guest.connect("93.184.216.34", 81)).rejects.toThrow("refused")
  expect(connections.size).toBe(0)
})

test("large transfers survive in both directions with a small guest window", async () => {
  const blob = randomBytes(3_000_000)
  const uploaded: Buffer[] = []
  const server = await listen((socket) => {
    socket.on("data", (d) => uploaded.push(d))
    socket.on("end", () => socket.end(blob))
  })
  const { guest } = setup({ "93.184.216.34:443": server.port })
  guest.window = 64
  const socket = await guest.connect("93.184.216.34", 443)
  const upload = randomBytes(2_000_000)
  await socket.write(upload)
  socket.fin()
  await guest.until(() => socket.remoteClosed, 15_000)
  expect(sha(Buffer.concat(uploaded))).toBe(sha(upload))
  expect(sha(socket.received)).toBe(sha(blob))
})

test("upload is throttled by the advertised window when the server stops reading", async () => {
  const server = await listen((socket) => socket.pause())
  const { guest } = setup({ "93.184.216.34:443": server.port })
  const socket = await guest.connect("93.184.216.34", 443)
  const writing = socket.write(randomBytes(8_000_000)).then(() => "done")
  expect(await Promise.race([writing, guest.quiet(400).then(() => "stalled")])).toBe("stalled")
  server.sockets[0]!.resume()
  server.sockets[0]!.on("data", () => {})
  expect(await writing).toBe("done")
})

test("lost segments are retransmitted after duplicate ACKs", async () => {
  const blob = randomBytes(200_000)
  const server = await listen((socket) => socket.end(blob))
  const { guest } = setup({ "93.184.216.34:80": server.port })
  const socket = await guest.connect("93.184.216.34", 80)
  await guest.until(() => socket.received.length > 20_000)
  guest.dropData = true
  await guest.quiet(30)
  guest.dropData = false
  await guest.until(() => socket.remoteClosed, 10_000)
  expect(sha(socket.received)).toBe(sha(blob))
})

test("duplicate and stale guest segments are not delivered twice", async () => {
  let received = ""
  const server = await listen((socket) => socket.on("data", (d) => (received += d)))
  const { guest } = setup({ "93.184.216.34:80": server.port })
  const socket = await guest.connect("93.184.216.34", 80)
  const start = socket.sequence
  await socket.write(Buffer.from("abcdef"))
  socket.raw(p.ACK | p.PSH, Buffer.from("abcdef"), start)
  socket.raw(p.ACK | p.PSH, Buffer.from("defXYZ"), start + 3)
  socket.raw(p.ACK | p.PSH, Buffer.from("gap"), start + 100)
  await guest.quiet(100)
  expect(received).toBe("abcdefXYZ")
})

test("stray segments for unknown connections are reset", async () => {
  const { guest } = setup()
  guest.sendIp(p.tcp(p.GUEST_IP, "93.184.216.34", { srcPort: 50000, dstPort: 80, seq: 5, ack: 77, flags: p.ACK, window: 100, data: Buffer.from("x") }))
  await guest.until(() => guest.strayTcp.length === 1)
  expect(guest.strayTcp[0]).toMatchObject({ flags: p.RST, seq: 77 })
})

test("a policy change resets connections that are no longer allowed", async () => {
  const server = await listen(() => {})
  const routes = { "10.20.1.1:5432": server.port, "93.184.216.34:443": server.port }
  const { guest, connections, state } = setup(routes, { egress_allow_cidrs: [{ cidr: "10.20.0.0/16" }] })
  const internal = await guest.connect("10.20.1.1", 5432)
  const external = await guest.connect("93.184.216.34", 443)
  state.network = configSchema.parse({}).network
  connections.reevaluate()
  await guest.until(() => internal.reset)
  await guest.quiet(50)
  expect(external.reset).toBe(false)
  expect(connections.size).toBe(1)
  await expect(guest.connect("10.20.1.1", 5432)).rejects.toThrow("refused")
})

test("a guest reset tears down the host connection", async () => {
  let closed = false
  const server = await listen((socket) => socket.on("end", () => (closed = true)).resume())
  const { guest, connections } = setup({ "93.184.216.34:443": server.port })
  const socket = await guest.connect("93.184.216.34", 443)
  socket.rst()
  await guest.until(() => connections.size === 0)
  await guest.quiet(50)
  expect(closed).toBe(true)
})

const fakeDns: DnsTransport = async (_server, query) => {
  const request = dnsPacket.decode(query)
  const name = request.questions![0]!.name
  const answers =
    name === "big.example"
      ? Array.from({ length: 200 }, (_, i) => ({ type: "A" as const, name, data: `93.184.${i}.1`, ttl: 1 }))
      : [
          { type: "A" as const, name, data: "93.184.216.34", ttl: 60 },
          { type: "A" as const, name, data: "10.0.0.1", ttl: 60 },
        ]
  return dnsPacket.encode({ type: "response", id: request.id, questions: request.questions, answers })
}
const question = (name: string, id = 9) => dnsPacket.encode({ type: "query", id, flags: dnsPacket.RECURSION_DESIRED, questions: [{ type: "A", name }] })

test("DNS is answered by the proxy at 10.0.2.3 and nowhere else", async () => {
  const { guest, dialled } = setup({}, {}, fakeDns)
  guest.udp(p.DNS_IP, 53, question("example.com"))
  guest.udp("8.8.8.8", 53, question("example.com"))
  guest.udp(p.GATEWAY_IP, 53, question("example.com"))
  await guest.until(() => guest.datagrams.length === 1)
  await guest.quiet(50)
  expect(guest.datagrams).toHaveLength(1)
  expect(guest.datagrams[0]).toMatchObject({ ip: p.DNS_IP, srcPort: 53, dstPort: 5555 })
  expect(dnsPacket.decode(guest.datagrams[0]!.data).answers).toMatchObject([{ data: "93.184.216.34" }])
  expect(dialled).toEqual([])
})

test("oversized DNS answers are truncated over UDP and served whole over TCP", async () => {
  const { guest } = setup({}, {}, fakeDns)
  guest.udp(p.DNS_IP, 53, question("big.example"))
  await guest.until(() => guest.datagrams.length === 1)
  const truncated = dnsPacket.decode(guest.datagrams[0]!.data) as dnsPacket.Packet & { flag_tc: boolean }
  expect([truncated.flag_tc, truncated.answers!.length]).toEqual([true, 0])

  const socket = await guest.connect(p.DNS_IP, 53)
  await socket.write(dnsPacket.streamEncode(dnsPacket.decode(question("big.example", 11))))
  await guest.until(() => socket.received.length >= 2 && socket.received.length >= 2 + socket.received.readUInt16BE(0))
  const full = dnsPacket.streamDecode(socket.received)
  expect([full.id, full.answers!.length]).toEqual([11, 200])
  socket.fin()
  await guest.until(() => socket.remoteClosed)
})

test("UDP is relayed to permitted destinations and replies come back from the same peer", async () => {
  const server = createSocket("udp4")
  cleanup.push(() => server.close())
  server.on("message", (message, from) => server.send(Buffer.concat([Buffer.from("re:"), message]), from.port, from.address))
  await new Promise<void>((resolve) => server.bind(0, "127.0.0.1", resolve))
  const { guest, connections, state } = setup({ "93.184.216.34:123": server.address().port })
  guest.udp("93.184.216.34", 123, Buffer.from("ping"))
  guest.udp("10.9.9.9", 123, Buffer.from("private"))
  await guest.until(() => guest.datagrams.length === 1)
  expect(guest.datagrams[0]).toMatchObject({ ip: "93.184.216.34", srcPort: 123, dstPort: 5555 })
  expect(guest.datagrams[0]!.data.toString()).toBe("re:ping")
  expect(connections.size).toBe(1)
  state.network = configSchema.parse({ network: { egress_deny_cidrs: ["93.184.216.0/24"] } }).network
  connections.reevaluate()
  expect(connections.size).toBe(0)
  guest.udp("93.184.216.34", 123, Buffer.from("again"))
  await guest.quiet(100)
  expect(guest.datagrams).toHaveLength(1)
})

test("ICMP, IPv6 and spoofed sources are dropped silently", async () => {
  const { guest, dialled } = setup()
  guest.sendIp(p.ipv4({ src: p.GUEST_IP, dst: "93.184.216.34", protocol: 1, payload: Buffer.from([8, 0, 0, 0, 0, 1, 0, 1]) }))
  guest.sendFrame(0x86dd, Buffer.alloc(40))
  guest.sendIp(p.tcp("10.0.2.99", "93.184.216.34", { srcPort: 1, dstPort: 80, seq: 1, ack: 0, flags: p.SYN, window: 100, data: Buffer.alloc(0) }))
  guest.sendFrame(p.ETH_IPV4, Buffer.from("garbage"))
  await guest.quiet(100)
  expect(guest.frames).toEqual([])
  expect(dialled).toEqual([])
})
