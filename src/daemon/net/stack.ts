import { createSocket, type Socket as UdpSocket } from "node:dgram"
import { connect } from "node:net"
import { Duplex } from "node:stream"
import dnsPacket from "dns-packet"

import { guestDnsExchange } from "./dns.ts"
import { isInternalIp, permits } from "./firewall.ts"
import type { Egress } from "./http.ts"
import * as p from "./packets.ts"

const MSS = p.MTU - 40
const MAX_UDP_PAYLOAD = p.MTU - 28
const WINDOW_SCALE = 7
const BUFFER_BYTES = 1 << 20
const MIN_BUFFER_BYTES = 32 * 1024
const STACK_BUFFER_BYTES = 32 * 1024 * 1024
const LINK_QUEUE_BYTES = 1 << 20
const MIN_MSS = 536
const RETRANSMIT_MS = 1000
const MAX_RETRANSMITS = 8
const MAX_TCP_CONNECTIONS = 1024
const MAX_UDP_FLOWS = 256
const MAX_UDP_BACKLOG = 128 * 1024
const MAX_DNS_IN_FLIGHT = 64
const UDP_IDLE_MS = 60_000

const seqDiff = (a: number, b: number) => (a - b) | 0

class TcpConnection {
  private state: "connecting" | "handshake" | "open" | "closed" = "connecting"
  private readonly iss = Math.floor(Math.random() * 0x100000000)
  private sendUnacked = this.iss
  private sendNext = this.iss
  private pending: Buffer = Buffer.alloc(0)
  private outgoing = 0
  private receiveNext: number
  private guestWindow: number
  private readonly guestShift: number
  private readonly ourShift: number
  private readonly mss: number
  private upstreamEnded = false
  private guestClosed = false
  private finAcknowledged = false
  private duplicateAcks = 0
  private retransmits = 0
  private timer: NodeJS.Timeout | null = null
  private readonly untrack: () => void

  private readonly stack: NetStack
  private readonly upstream: Duplex
  private readonly remoteIp: string
  private readonly remotePort: number
  private readonly guestPort: number

  constructor(stack: NetStack, upstream: Duplex, remoteIp: string, syn: p.Tcp, untrack: (reset: () => void) => () => void) {
    this.stack = stack
    this.upstream = upstream
    this.remoteIp = remoteIp
    this.remotePort = syn.dstPort
    this.guestPort = syn.srcPort
    this.receiveNext = (syn.seq + 1) >>> 0
    this.guestWindow = syn.window
    this.guestShift = syn.windowScale ?? 0
    this.ourShift = syn.windowScale === undefined ? 0 : WINDOW_SCALE
    this.mss = Math.max(MIN_MSS, Math.min(syn.mss ?? MIN_MSS, MSS))
    this.untrack = untrack(() => this.abort())

    upstream.on("data", (chunk: Buffer) => {
      this.setPending(Buffer.concat([this.pending, chunk]))
      if (!this.mayBuffer()) upstream.pause()
      this.pump()
    })
    upstream.on("end", () => {
      this.upstreamEnded = true
      this.pump()
    })
    upstream.on("drain", () => {
      if (this.state === "open") this.send(p.ACK)
    })
    upstream.on("error", () => this.abort())
    upstream.on("close", () => {
      if (!this.upstreamEnded) this.abort()
    })
  }

  ready(): void {
    if (this.state !== "connecting") return
    this.state = "handshake"
    this.sendNext = (this.iss + 1) >>> 0
    this.send(p.SYN | p.ACK, undefined, this.iss)
    this.arm()
  }

  private setOutgoing(next: number): void {
    this.stack.outgoingBytes += next - this.outgoing
    this.outgoing = next
  }

  private setPending(next: Buffer): void {
    this.stack.pendingBytes += next.length - this.pending.length
    this.pending = next
  }

  private mayBuffer(): boolean {
    if (this.pending.length < MIN_BUFFER_BYTES) return true
    return this.pending.length < BUFFER_BYTES && this.stack.pendingBytes < STACK_BUFFER_BYTES
  }

  private free(): number {
    const limit = this.stack.outgoingBytes >= STACK_BUFFER_BYTES ? MIN_BUFFER_BYTES : this.stack.bufferLimit()
    return Math.max(0, limit - this.upstream.writableLength)
  }

  private window(): number {
    return Math.min(0xffff, this.free() >> this.ourShift)
  }

  private send(flags: number, data: Buffer = Buffer.alloc(0), seq = this.sendNext): void {
    const handshake = (flags & p.SYN) !== 0
    this.stack.sendIp(
      p.tcp(this.remoteIp, p.GUEST_IP, {
        srcPort: this.remotePort,
        dstPort: this.guestPort,
        seq,
        ack: this.receiveNext,
        flags,
        window: handshake ? 0xffff : this.window(),
        mss: handshake ? MSS : undefined,
        windowScale: handshake && this.ourShift ? WINDOW_SCALE : undefined,
        data,
      }),
    )
  }

  private arm(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (this.state === "closed" || this.sendNext === this.sendUnacked) return
    this.timer = setTimeout(() => {
      this.timer = null
      if (++this.retransmits > MAX_RETRANSMITS) return this.abort()
      if (this.state === "handshake") {
        this.send(p.SYN | p.ACK, undefined, this.iss)
        return this.arm()
      }
      this.sendNext = this.sendUnacked
      this.pump()
    }, RETRANSMIT_MS)
    this.timer.unref()
  }

  private pump(): void {
    if (this.state !== "open") return
    for (;;) {
      const inFlight = seqDiff(this.sendNext, this.sendUnacked)
      const length = Math.min(this.mss, this.pending.length - inFlight, this.guestWindow - inFlight)
      if (length > 0) {
        this.send(p.ACK | p.PSH, this.pending.subarray(inFlight, inFlight + length))
        this.sendNext = (this.sendNext + length) >>> 0
      } else {
        if (this.upstreamEnded && !this.finAcknowledged && inFlight === this.pending.length) {
          this.send(p.FIN | p.ACK)
          this.sendNext = (this.sendNext + 1) >>> 0
        }
        break
      }
    }
    if (!this.timer) this.arm()
    if (this.mayBuffer()) this.upstream.resume()
  }

  receive(segment: p.Tcp): void {
    if (segment.flags & p.RST) return this.close()
    if (this.state === "connecting") return
    if (segment.flags & p.SYN) {
      if (this.state === "handshake") this.send(p.SYN | p.ACK, undefined, this.iss)
      return
    }
    if (!(segment.flags & p.ACK)) return
    if (this.state === "handshake") {
      if (segment.ack !== (this.iss + 1) >>> 0) return
      this.state = "open"
      this.sendUnacked = segment.ack
      this.retransmits = 0
      this.arm()
    }

    const outstanding = seqDiff(this.sendNext, this.sendUnacked)
    const acked = seqDiff(segment.ack, this.sendUnacked)
    if (acked > 0 && acked <= outstanding) {
      if (acked > this.pending.length) this.finAcknowledged = true
      this.setPending(this.pending.subarray(Math.min(acked, this.pending.length)))
      this.sendUnacked = segment.ack
      this.duplicateAcks = 0
      this.retransmits = 0
      this.arm()
    } else if (acked === 0 && outstanding > 0 && segment.data.length === 0 && !(segment.flags & p.FIN) && ++this.duplicateAcks === 3) {
      this.sendNext = this.sendUnacked
    }
    this.guestWindow = segment.window << this.guestShift

    const overlap = seqDiff(this.receiveNext, segment.seq)
    const inOrder = overlap >= 0 && overlap <= segment.data.length && !this.guestClosed
    const fresh = inOrder ? segment.data.subarray(overlap, overlap + this.free()) : segment.data.subarray(0, 0)
    if (fresh.length) {
      if (this.upstream.destroyed) return this.abort()
      this.receiveNext = (this.receiveNext + fresh.length) >>> 0
      this.setOutgoing(this.outgoing + fresh.length)
      this.upstream.write(fresh, () => {
        if (this.state !== "closed") this.setOutgoing(this.outgoing - fresh.length)
      })
    }
    if (inOrder && segment.flags & p.FIN && overlap + fresh.length === segment.data.length) {
      this.receiveNext = (this.receiveNext + 1) >>> 0
      this.guestClosed = true
      this.upstream.end()
    }
    if (segment.data.length > 0 || segment.flags & p.FIN) this.send(p.ACK)

    if (this.guestClosed && this.finAcknowledged) return this.close()
    this.pump()
  }

  abort(): void {
    if (this.state === "closed") return
    this.stack.sendIp(
      p.tcp(this.remoteIp, p.GUEST_IP, {
        srcPort: this.remotePort,
        dstPort: this.guestPort,
        seq: this.sendNext,
        ack: this.receiveNext,
        flags: p.RST | p.ACK,
        window: 0,
        data: Buffer.alloc(0),
      }),
    )
    this.close()
  }

  close(): void {
    if (this.state === "closed") return
    this.state = "closed"
    this.setPending(Buffer.alloc(0))
    this.setOutgoing(0)
    if (this.timer) clearTimeout(this.timer)
    this.untrack()
    this.stack.forget(this.guestPort, this.remoteIp, this.remotePort)
    this.upstream.destroy()
  }
}

type UdpFlow = { socket: UdpSocket; timer: NodeJS.Timeout; close: () => void }

export class NetStack {
  private readonly link: Duplex
  private readonly egress: Egress
  private guestMac: Buffer = Buffer.alloc(6, 0xff)
  private buffered: Buffer = Buffer.alloc(0)
  private readonly tcp = new Map<string, TcpConnection>()
  private readonly udp = new Map<string, UdpFlow>()
  private readonly opening = new Set<string>()
  private closed = false
  private dnsInFlight = 0
  pendingBytes = 0
  outgoingBytes = 0

  constructor(link: Duplex, egress: Egress) {
    this.link = link
    this.egress = egress
    link.on("data", (chunk: Buffer) => this.onBytes(chunk))
    link.on("error", () => this.close())
    link.on("close", () => this.close())
  }

  close(): void {
    this.closed = true
    for (const connection of [...this.tcp.values()]) connection.close()
    for (const flow of [...this.udp.values()]) flow.close()
  }

  forget(guestPort: number, ip: string, port: number): void {
    this.tcp.delete(`${guestPort}|${ip}|${port}`)
  }

  sendIp(packet: Buffer): void {
    this.sendFrame(p.ethernet(this.guestMac, p.GATEWAY_MAC, p.ETH_IPV4, packet))
  }

  private sendFrame(frame: Buffer): void {
    if (this.link.destroyed || !this.link.writable || this.link.writableLength > LINK_QUEUE_BYTES) return
    const length = Buffer.alloc(4)
    length.writeUInt32BE(frame.length)
    this.link.write(Buffer.concat([length, frame]))
  }

  private onBytes(chunk: Buffer): void {
    this.buffered = this.buffered.length ? Buffer.concat([this.buffered, chunk]) : chunk
    while (this.buffered.length >= 4) {
      const length = this.buffered.readUInt32BE(0)
      if (this.buffered.length < 4 + length) break
      const frame = this.buffered.subarray(4, 4 + length)
      this.buffered = this.buffered.subarray(4 + length)
      try {
        this.onFrame(frame)
      } catch (error) {
        console.error("netstack: dropped a frame", error)
      }
    }
  }

  private onFrame(frame: Buffer): void {
    if (frame.length < 14) return
    const type = frame.readUInt16BE(12)
    const payload = frame.subarray(14)
    if (type === p.ETH_ARP) {
      const request = p.parseArp(payload)
      if (request?.operation !== 1 || (request.targetIp !== p.GATEWAY_IP && request.targetIp !== p.DNS_IP)) return
      this.sendFrame(p.ethernet(request.senderMac, p.GATEWAY_MAC, p.ETH_ARP, p.arp(2, p.GATEWAY_MAC, request.targetIp, request.senderMac, request.senderIp)))
      return
    }
    if (type !== p.ETH_IPV4) return
    const packet = p.parseIpv4(payload)
    if (!packet || packet.src !== p.GUEST_IP) return
    this.guestMac = Buffer.from(frame.subarray(6, 12))
    if (packet.protocol === p.PROTO_TCP) {
      const segment = p.parseTcp(packet.payload)
      if (segment) this.onTcp(packet.dst, segment)
    } else if (packet.protocol === p.PROTO_UDP) {
      const datagram = p.parseUdp(packet.payload)
      if (datagram) this.onUdp(packet.dst, datagram)
    }
  }

  private refuse(ip: string, segment: p.Tcp): void {
    if (segment.flags & p.RST) return
    const length = segment.data.length + (segment.flags & p.SYN ? 1 : 0) + (segment.flags & p.FIN ? 1 : 0)
    const reset = segment.flags & p.ACK ? { seq: segment.ack, ack: 0, flags: p.RST } : { seq: 0, ack: (segment.seq + length) >>> 0, flags: p.RST | p.ACK }
    this.sendIp(p.tcp(ip, p.GUEST_IP, { srcPort: segment.dstPort, dstPort: segment.srcPort, window: 0, data: Buffer.alloc(0), ...reset }))
  }

  private onTcp(ip: string, segment: p.Tcp): void {
    const key = `${segment.srcPort}|${ip}|${segment.dstPort}`
    const existing = this.tcp.get(key)
    if (existing) return existing.receive(segment)
    if ((segment.flags & (p.SYN | p.ACK | p.RST)) !== p.SYN) return this.refuse(ip, segment)

    if (isInternalIp(ip)) return this.openInternal(key, ip, segment)

    const dns = ip === p.DNS_IP && segment.dstPort === 53
    const virtual = ip === p.GATEWAY_IP || ip === p.DNS_IP
    if (this.tcp.size >= MAX_TCP_CONNECTIONS || (virtual && !dns) || (!virtual && !permits(this.egress.policy(), ip, segment.dstPort)))
      return this.refuse(ip, segment)

    if (dns) {
      const connection = new TcpConnection(this, this.dnsStream(), ip, segment, () => () => {})
      this.tcp.set(key, connection)
      return connection.ready()
    }
    const target = this.egress.route?.(ip, segment.dstPort) ?? { host: ip, port: segment.dstPort }
    const socket = connect({ ...target, allowHalfOpen: true })
    socket.setNoDelay(true)
    const connection = new TcpConnection(this, socket, ip, segment, (reset) =>
      this.egress.connections.track({ ip, port: segment.dstPort, policy: this.egress.policy, reset }),
    )
    this.tcp.set(key, connection)
    socket.once("connect", () => connection.ready())
  }

  private openInternal(key: string, ip: string, segment: p.Tcp): void {
    if (this.opening.has(key)) return
    if (!this.egress.internal || this.tcp.size + this.opening.size >= MAX_TCP_CONNECTIONS) return this.refuse(ip, segment)
    this.opening.add(key)
    this.egress.internal
      .connect(ip, segment.dstPort)
      .then(
        (stream) => {
          if (this.closed) return stream.destroy()
          const connection = new TcpConnection(this, stream, ip, segment, () => () => {})
          this.tcp.set(key, connection)
          connection.ready()
        },
        () => this.refuse(ip, segment),
      )
      .finally(() => this.opening.delete(key))
  }

  private async resolve(query: Buffer, tcp: boolean): Promise<Buffer | null> {
    if (this.dnsInFlight >= MAX_DNS_IN_FLIGHT) return null
    this.dnsInFlight++
    try {
      return await guestDnsExchange(this.egress.policy(), query, tcp, this.egress.transport, this.egress.internal?.address)
    } catch {
      return null
    } finally {
      this.dnsInFlight--
    }
  }

  bufferLimit(): number {
    return Math.min(BUFFER_BYTES, Math.max(MIN_BUFFER_BYTES, Math.floor(STACK_BUFFER_BYTES / Math.max(1, this.tcp.size))))
  }

  private dnsStream(): Duplex {
    let received = Buffer.alloc(0)
    let readerReady: (() => void) | null = null
    const resolve = (query: Buffer) => this.resolve(query, true)
    return new Duplex({
      allowHalfOpen: false,
      read() {
        readerReady?.()
        readerReady = null
      },
      write(chunk: Buffer, _encoding, done) {
        received = Buffer.concat([received, chunk])
        const queries: Buffer[] = []
        while (received.length >= 2 && received.length >= 2 + received.readUInt16BE(0)) {
          queries.push(received.subarray(2, 2 + received.readUInt16BE(0)))
          received = received.subarray(2 + queries.at(-1)!.length)
        }
        const answerAll = async () => {
          for (const query of queries) {
            const answer = await resolve(query)
            if (!answer) continue
            const length = Buffer.alloc(2)
            length.writeUInt16BE(answer.length)
            if (!this.push(Buffer.concat([length, answer]))) await new Promise<void>((ready) => (readerReady = ready))
          }
        }
        void answerAll().then(
          () => done(),
          (error: Error) => done(error),
        )
      },
      final(done) {
        this.push(null)
        done()
      },
    })
  }

  private onUdp(ip: string, datagram: p.Udp): void {
    const reply = (data: Buffer) => this.sendIp(p.udp(ip, p.GUEST_IP, { srcPort: datagram.dstPort, dstPort: datagram.srcPort, data }))
    if (ip === p.DNS_IP && datagram.dstPort === 53) {
      void this.resolve(datagram.data, false).then(
        (answer) => {
          if (!answer) return
          if (answer.length <= MAX_UDP_PAYLOAD) return reply(answer)
          const full = dnsPacket.decode(answer)
          reply(
            dnsPacket.encode({
              type: "response",
              id: full.id,
              flags: ((full.flags ?? 0) & 0x7fff) | dnsPacket.TRUNCATED_RESPONSE,
              questions: full.questions,
              answers: [],
            }),
          )
        },
        () => {},
      )
      return
    }
    if (ip === p.GATEWAY_IP || ip === p.DNS_IP || !permits(this.egress.policy(), ip, datagram.dstPort)) return

    const key = `${datagram.srcPort}|${ip}|${datagram.dstPort}`
    const target = this.egress.route?.(ip, datagram.dstPort) ?? { host: ip, port: datagram.dstPort }
    let flow = this.udp.get(key)
    if (!flow) {
      if (this.udp.size >= MAX_UDP_FLOWS) this.udp.values().next().value!.close()
      const socket = createSocket("udp4")
      const untrack = this.egress.connections.track({ ip, port: datagram.dstPort, policy: this.egress.policy, reset: () => close() })
      const close = () => {
        clearTimeout(created.timer)
        untrack()
        this.udp.delete(key)
        socket.close()
      }
      const created: UdpFlow = { socket, close, timer: setTimeout(close, UDP_IDLE_MS).unref() }
      socket.on("error", close)
      socket.on("message", (message, from) => {
        if (from.address === target.host && from.port === target.port && message.length <= MAX_UDP_PAYLOAD) reply(message)
      })
      this.udp.set(key, (flow = created))
    }
    flow.timer.refresh()
    if (flow.socket.getSendQueueSize() <= MAX_UDP_BACKLOG) flow.socket.send(Buffer.from(datagram.data), target.port, target.host)
  }
}
