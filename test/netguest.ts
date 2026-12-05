import { duplexPair, type Duplex } from "node:stream"

import * as p from "../src/daemon/net/packets.ts"

const MAC = Buffer.from("525400123456", "hex")

type Waiter = { test: () => boolean; resolve: () => void }

export class GuestTcp {
  received: Buffer = Buffer.alloc(0)
  reset = false
  remoteClosed = false
  established = false
  private seq = 1000
  private ack = 0
  private peerWindow = 0
  private peerShift = 0
  private acked = 1000
  private readonly guest: Guest
  readonly ip: string
  readonly port: number
  readonly localPort: number

  constructor(guest: Guest, ip: string, port: number, localPort: number) {
    this.guest = guest
    this.ip = ip
    this.port = port
    this.localPort = localPort
  }

  private emit(flags: number, data: Buffer = Buffer.alloc(0), extra: Partial<p.Tcp> = {}) {
    this.guest.sendIp(
      p.tcp(p.GUEST_IP, this.ip, {
        srcPort: this.localPort,
        dstPort: this.port,
        seq: this.seq,
        ack: this.ack,
        flags,
        window: this.guest.window,
        data,
        ...extra,
      }),
    )
  }

  syn() {
    this.emit(p.SYN, undefined, { mss: 1460, windowScale: 7, window: 0xffff })
    this.seq++
  }

  onSegment(segment: p.Tcp) {
    if (segment.flags & p.RST) return void (this.reset = true)
    if (segment.flags & p.SYN) {
      this.ack = (segment.seq + 1) >>> 0
      this.peerShift = segment.windowScale ?? 0
      this.peerWindow = segment.window
      this.established = true
      return this.emit(p.ACK)
    }
    if (segment.flags & p.ACK) this.acked = segment.ack
    this.peerWindow = segment.window << this.peerShift
    if (segment.seq !== this.ack) return segment.data.length ? this.emit(p.ACK) : undefined
    if (segment.data.length && !this.guest.dropData) {
      this.received = Buffer.concat([this.received, segment.data])
      this.ack = (this.ack + segment.data.length) >>> 0
    }
    if (segment.flags & p.FIN && !this.guest.dropData) {
      this.ack = (this.ack + 1) >>> 0
      this.remoteClosed = true
    }
    if (segment.data.length || segment.flags & p.FIN) this.emit(p.ACK)
  }

  async write(data: Buffer) {
    for (let offset = 0; offset < data.length;) {
      await this.guest.until(() => this.reset || this.peerWindow - ((this.seq - this.acked) | 0) > 0)
      if (this.reset) throw new Error("connection reset")
      const length = Math.min(1460, data.length - offset, this.peerWindow - ((this.seq - this.acked) | 0))
      this.emit(p.ACK | p.PSH, data.subarray(offset, offset + length))
      this.seq = (this.seq + length) >>> 0
      offset += length
    }
  }

  raw(flags: number, data: Buffer, seq: number) {
    this.emit(flags, data, { seq })
  }

  get sequence() {
    return this.seq
  }

  fin() {
    this.emit(p.FIN | p.ACK)
    this.seq++
  }

  rst() {
    this.emit(p.RST | p.ACK)
  }
}

export class Guest {
  readonly link: Duplex
  private readonly wire: Duplex
  private buffered: Buffer = Buffer.alloc(0)
  private readonly waiters = new Set<Waiter>()
  private readonly sockets = new Map<string, GuestTcp>()
  private nextPort = 40000
  window = 0xffff
  dropData = false
  frames: { type: number; payload: Buffer }[] = []
  datagrams: { ip: string; srcPort: number; dstPort: number; data: Buffer }[] = []
  strayTcp: p.Tcp[] = []

  constructor() {
    ;[this.link, this.wire] = duplexPair()
    this.wire.on("data", (chunk: Buffer) => {
      this.buffered = Buffer.concat([this.buffered, chunk])
      while (this.buffered.length >= 4 && this.buffered.length >= 4 + this.buffered.readUInt32BE(0)) {
        const frame = this.buffered.subarray(4, 4 + this.buffered.readUInt32BE(0))
        this.buffered = this.buffered.subarray(4 + frame.length)
        this.onFrame(frame)
      }
      this.settle()
    })
    const poll = setInterval(() => this.settle(), 10)
    poll.unref()
  }

  private settle() {
    for (const waiter of [...this.waiters]) {
      if (!waiter.test()) continue
      this.waiters.delete(waiter)
      waiter.resolve()
    }
  }

  private onFrame(frame: Buffer) {
    const type = frame.readUInt16BE(12)
    this.frames.push({ type, payload: frame.subarray(14) })
    if (type !== p.ETH_IPV4) return
    const packet = p.parseIpv4(frame.subarray(14))!
    if (p.checksum(frame.subarray(14, 34)) !== 0) throw new Error("bad IPv4 header checksum")
    const pseudo = Buffer.concat([
      p.ipToBytes(packet.src),
      p.ipToBytes(packet.dst),
      Buffer.from([0, packet.protocol, packet.payload.length >> 8, packet.payload.length & 0xff]),
    ])
    if (p.checksum(pseudo, packet.payload) !== 0) throw new Error("bad transport checksum")
    if (packet.protocol === p.PROTO_UDP) {
      const datagram = p.parseUdp(packet.payload)!
      this.datagrams.push({ ip: packet.src, ...datagram })
    } else if (packet.protocol === p.PROTO_TCP) {
      const segment = p.parseTcp(packet.payload)!
      const socket = this.sockets.get(`${segment.dstPort}|${packet.src}|${segment.srcPort}`)
      if (socket) socket.onSegment(segment)
      else this.strayTcp.push(segment)
    }
  }

  sendFrame(type: number, payload: Buffer) {
    const frame = p.ethernet(p.GATEWAY_MAC, MAC, type, payload)
    const length = Buffer.alloc(4)
    length.writeUInt32BE(frame.length)
    this.wire.write(Buffer.concat([length, frame]))
  }

  sendIp(packet: Buffer) {
    this.sendFrame(p.ETH_IPV4, packet)
  }

  arp(targetIp: string) {
    this.sendFrame(p.ETH_ARP, p.arp(1, MAC, p.GUEST_IP, Buffer.alloc(6), targetIp))
  }

  udp(ip: string, port: number, data: Buffer, srcPort = 5555) {
    this.sendIp(p.udp(p.GUEST_IP, ip, { srcPort, dstPort: port, data }))
  }

  until(test: () => boolean, ms = 3000): Promise<void> {
    if (test()) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => (this.waiters.delete(waiter), reject(new Error("timed out waiting for the network stack"))), ms)
      const waiter: Waiter = { test, resolve: () => (clearTimeout(timer), resolve()) }
      this.waiters.add(waiter)
    })
  }

  socket(ip: string, port: number): GuestTcp {
    const socket = new GuestTcp(this, ip, port, this.nextPort++)
    this.sockets.set(`${socket.localPort}|${ip}|${port}`, socket)
    socket.syn()
    return socket
  }

  async connect(ip: string, port: number): Promise<GuestTcp> {
    const socket = this.socket(ip, port)
    await this.until(() => socket.established || socket.reset)
    if (socket.reset) throw new Error("connection refused")
    return socket
  }

  quiet(ms = 150): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
  }
}
