export const GATEWAY_IP = "10.0.2.2"
export const DNS_IP = "10.0.2.3"
export const GUEST_IP = "10.0.2.15"
export const GATEWAY_MAC = Buffer.from("52550a000202", "hex")
export const MTU = 1500

export const ETH_ARP = 0x0806
export const ETH_IPV4 = 0x0800
export const PROTO_TCP = 6
export const PROTO_UDP = 17

export const FIN = 0x01
export const SYN = 0x02
export const RST = 0x04
export const PSH = 0x08
export const ACK = 0x10

export const ipToBytes = (ip: string) => Buffer.from(ip.split(".").map(Number))
export const bytesToIp = (bytes: Buffer, offset: number) => `${bytes[offset]}.${bytes[offset + 1]}.${bytes[offset + 2]}.${bytes[offset + 3]}`

export function checksum(...parts: Buffer[]): number {
  let sum = 0
  let odd = false
  for (const part of parts) {
    for (const byte of part) {
      sum += odd ? byte : byte << 8
      odd = !odd
    }
  }
  while (sum >> 16) sum = (sum & 0xffff) + (sum >> 16)
  return ~sum & 0xffff
}

export function ethernet(dst: Buffer, src: Buffer, type: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(14)
  dst.copy(header, 0)
  src.copy(header, 6)
  header.writeUInt16BE(type, 12)
  return Buffer.concat([header, payload])
}

export type Arp = { operation: number; senderMac: Buffer; senderIp: string; targetIp: string }

export function parseArp(packet: Buffer): Arp | null {
  if (packet.length < 28 || packet.readUInt16BE(0) !== 1 || packet.readUInt16BE(2) !== ETH_IPV4) return null
  return { operation: packet.readUInt16BE(6), senderMac: packet.subarray(8, 14), senderIp: bytesToIp(packet, 14), targetIp: bytesToIp(packet, 24) }
}

export function arp(operation: number, senderMac: Buffer, senderIp: string, targetMac: Buffer, targetIp: string): Buffer {
  const packet = Buffer.alloc(28)
  packet.writeUInt16BE(1, 0)
  packet.writeUInt16BE(ETH_IPV4, 2)
  packet[4] = 6
  packet[5] = 4
  packet.writeUInt16BE(operation, 6)
  senderMac.copy(packet, 8)
  ipToBytes(senderIp).copy(packet, 14)
  targetMac.copy(packet, 18)
  ipToBytes(targetIp).copy(packet, 24)
  return packet
}

export type Ipv4 = { src: string; dst: string; protocol: number; payload: Buffer }

export function parseIpv4(packet: Buffer): Ipv4 | null {
  if (packet.length < 20 || packet[0]! >> 4 !== 4) return null
  const headerLength = (packet[0]! & 0x0f) * 4
  const totalLength = packet.readUInt16BE(2)
  const fragmented = (packet.readUInt16BE(6) & 0x3fff) !== 0
  if (headerLength < 20 || totalLength < headerLength || totalLength > packet.length || fragmented) return null
  return { src: bytesToIp(packet, 12), dst: bytesToIp(packet, 16), protocol: packet[9]!, payload: packet.subarray(headerLength, totalLength) }
}

let identification = 0

export function ipv4({ src, dst, protocol, payload }: Ipv4): Buffer {
  const header = Buffer.alloc(20)
  header[0] = 0x45
  header.writeUInt16BE(20 + payload.length, 2)
  header.writeUInt16BE((identification = (identification + 1) & 0xffff), 4)
  header.writeUInt16BE(0x4000, 6)
  header[8] = 64
  header[9] = protocol
  ipToBytes(src).copy(header, 12)
  ipToBytes(dst).copy(header, 16)
  header.writeUInt16BE(checksum(header), 10)
  return Buffer.concat([header, payload])
}

function pseudoHeader(src: string, dst: string, protocol: number, length: number): Buffer {
  const pseudo = Buffer.alloc(12)
  ipToBytes(src).copy(pseudo, 0)
  ipToBytes(dst).copy(pseudo, 4)
  pseudo[9] = protocol
  pseudo.writeUInt16BE(length, 10)
  return pseudo
}

export type Udp = { srcPort: number; dstPort: number; data: Buffer }

export function parseUdp(segment: Buffer): Udp | null {
  if (segment.length < 8 || segment.readUInt16BE(4) < 8 || segment.readUInt16BE(4) > segment.length) return null
  return { srcPort: segment.readUInt16BE(0), dstPort: segment.readUInt16BE(2), data: segment.subarray(8, segment.readUInt16BE(4)) }
}

export function udp(src: string, dst: string, { srcPort, dstPort, data }: Udp): Buffer {
  const header = Buffer.alloc(8)
  header.writeUInt16BE(srcPort, 0)
  header.writeUInt16BE(dstPort, 2)
  header.writeUInt16BE(8 + data.length, 4)
  header.writeUInt16BE(checksum(pseudoHeader(src, dst, PROTO_UDP, 8 + data.length), header, data) || 0xffff, 6)
  return ipv4({ src, dst, protocol: PROTO_UDP, payload: Buffer.concat([header, data]) })
}

export type Tcp = {
  srcPort: number
  dstPort: number
  seq: number
  ack: number
  flags: number
  window: number
  mss?: number
  windowScale?: number
  data: Buffer
}

export function parseTcp(segment: Buffer): Tcp | null {
  if (segment.length < 20) return null
  const headerLength = (segment[12]! >> 4) * 4
  if (headerLength < 20 || headerLength > segment.length) return null
  const tcp: Tcp = {
    srcPort: segment.readUInt16BE(0),
    dstPort: segment.readUInt16BE(2),
    seq: segment.readUInt32BE(4),
    ack: segment.readUInt32BE(8),
    flags: segment[13]!,
    window: segment.readUInt16BE(14),
    data: segment.subarray(headerLength),
  }
  for (let i = 20; i < headerLength;) {
    const kind = segment[i]!
    if (kind === 0) break
    if (kind === 1) {
      i++
      continue
    }
    const length = segment[i + 1] ?? 0
    if (length < 2 || i + length > headerLength) break
    if (kind === 2 && length === 4) tcp.mss = segment.readUInt16BE(i + 2)
    if (kind === 3 && length === 3) tcp.windowScale = Math.min(segment[i + 2]!, 14)
    i += length
  }
  return tcp
}

export function tcp(src: string, dst: string, { srcPort, dstPort, seq, ack, flags, window, mss, windowScale, data }: Tcp): Buffer {
  const options = Buffer.concat([
    mss === undefined ? Buffer.alloc(0) : Buffer.from([2, 4, mss >> 8, mss & 0xff]),
    windowScale === undefined ? Buffer.alloc(0) : Buffer.from([1, 3, 3, windowScale]),
  ])
  const header = Buffer.alloc(20 + options.length)
  header.writeUInt16BE(srcPort, 0)
  header.writeUInt16BE(dstPort, 2)
  header.writeUInt32BE(seq >>> 0, 4)
  header.writeUInt32BE(ack >>> 0, 8)
  header[12] = (header.length / 4) << 4
  header[13] = flags
  header.writeUInt16BE(window, 14)
  options.copy(header, 20)
  header.writeUInt16BE(checksum(pseudoHeader(src, dst, PROTO_TCP, header.length + data.length), header, data), 16)
  return ipv4({ src, dst, protocol: PROTO_TCP, payload: Buffer.concat([header, data]) })
}
