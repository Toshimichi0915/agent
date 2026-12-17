import { createSocket } from "node:dgram"
import { connect } from "node:net"
import dnsPacket, { type Answer, type Packet } from "dns-packet"

import { ApiError } from "../errors.ts"
import { canonical, inBlockedDomain, permits, zoneFor, type Policy } from "./firewall.ts"

export type DnsServer = { ip: string; port: number }
export type DnsTransport = (server: DnsServer, query: Buffer, tcp: boolean) => Promise<Buffer>

const TIMEOUT_MS = 3000
const ZONE_QTYPES = new Set(["A", "AAAA", "CNAME", "SRV"])
const SERVFAIL = 2
const NOTIMP = 4
const NXDOMAIN = 3
const SERVICE_TTL_S = 5

export const networkTransport: DnsTransport = (server, query, tcp) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error("DNS query timed out")), TIMEOUT_MS)
    const finish = (error: Error | null, answer?: Buffer) => {
      clearTimeout(timer)
      close()
      if (error) reject(error)
      else resolve(answer!)
    }
    let close: () => void
    if (tcp) {
      const socket = connect({ host: server.ip, port: server.port })
      close = () => socket.destroy()
      let received = Buffer.alloc(0)
      socket.on("error", finish)
      socket.on("connect", () => {
        const length = Buffer.alloc(2)
        length.writeUInt16BE(query.length)
        socket.write(Buffer.concat([length, query]))
      })
      socket.on("data", (chunk) => {
        received = Buffer.concat([received, chunk])
        if (received.length >= 2 && received.length >= 2 + received.readUInt16BE(0)) finish(null, received.subarray(2, 2 + received.readUInt16BE(0)))
      })
      socket.on("end", () => finish(new Error("DNS connection closed")))
    } else {
      const socket = createSocket(server.ip.includes(":") ? "udp6" : "udp4")
      close = () => socket.close()
      socket.on("error", finish)
      socket.on("message", (message) => {
        if (message.length >= 2 && message.readUInt16BE(0) === query.readUInt16BE(0)) finish(null, message)
      })
      socket.connect(server.port, server.ip, () => socket.send(query))
    }
  })

function reply(query: Packet, rcode: number): Buffer {
  return dnsPacket.encode({
    type: "response",
    id: query.id,
    flags: (query.flags ?? 0) & dnsPacket.RECURSION_DESIRED,
    questions: query.questions,
    answers: [],
    ...{ rcode },
  } as Packet)
}

function withRcode(buffer: Buffer, rcode: number): Buffer {
  buffer[3] = (buffer[3]! & 0xf0) | rcode
  return buffer
}

function addressOf(record: Answer): string | null {
  return record.type === "A" || record.type === "AAAA" ? record.data : null
}

export async function dnsExchange(
  policy: Policy,
  query: Buffer,
  tcp = false,
  transport: DnsTransport = networkTransport,
  stripped: string[] = [],
): Promise<Buffer | null> {
  let request: Packet
  try {
    request = dnsPacket.decode(query)
  } catch {
    return null
  }
  const question = request.questions?.length === 1 ? request.questions[0]! : null
  if (request.type !== "query" || !question) return null
  if ((request as { opcode?: string }).opcode !== "QUERY") return withRcode(reply(request, 0), NOTIMP)

  if (inBlockedDomain(policy, question.name)) return withRcode(reply(request, 0), NXDOMAIN)
  const zone = zoneFor(policy, question.name)
  if (zone && !ZONE_QTYPES.has(question.type)) return reply(request, 0)
  const servers = zone ? [zone] : policy.resolvers.flatMap((ip) => (canonical(ip) ? [{ ip: canonical(ip)!.toString(), port: 53 }] : []))

  for (const server of servers) {
    try {
      const raw = await transport(server, query, tcp)
      const response = dnsPacket.decode(raw)
      const keep = (record: Answer) => {
        if (record.type === "OPT") return true
        if (zone && !ZONE_QTYPES.has(record.type)) return false
        const address = addressOf(record)
        if (address === null || permits(policy, address, null)) return true
        stripped.push(address)
        return false
      }
      const sections = [response.answers ?? [], response.authorities ?? [], response.additionals ?? []]
      const kept = sections.map((records) => records.filter(keep))
      if (kept.every((records, i) => records.length === sections[i]!.length)) return raw
      const [answers, authorities, additionals] = kept
      const filtered = dnsPacket.encode({ ...response, answers, authorities, additionals })
      dnsPacket.decode(filtered)
      return withRcode(filtered, (raw[3]! & 0x0f) as number)
    } catch {
      continue
    }
  }
  return withRcode(reply(request, 0), SERVFAIL)
}

const MAX_TCP_MESSAGE = 0xffff

const serviceReply = (request: Packet, name: string, address: string | null) =>
  dnsPacket.encode({
    type: "response",
    id: request.id,
    flags: ((request.flags ?? 0) & dnsPacket.RECURSION_DESIRED) | dnsPacket.RECURSION_AVAILABLE | dnsPacket.AUTHORITATIVE_ANSWER,
    questions: request.questions,
    answers: address ? [{ type: "A", name, ttl: SERVICE_TTL_S, data: address }] : [],
  })

export async function guestDnsExchange(
  policy: Policy,
  query: Buffer,
  tcp: boolean,
  transport?: DnsTransport,
  serviceAddress: (host: string) => string | null = () => null,
): Promise<Buffer | null> {
  let request: Packet
  try {
    request = dnsPacket.decode(query)
    const question = request.type === "query" && request.questions?.length === 1 ? request.questions[0]! : null
    const address = question && serviceAddress(question.name)
    if (address) return serviceReply(request, question.name, question.type === "A" ? address : null)
    if (request.type === "query" && request.questions?.length === 1 && request.questions[0]!.type === "AAAA") return reply(request, 0)
  } catch {
    return null
  }
  const answer = await dnsExchange(policy, query, tcp, transport)
  return answer && answer.length > MAX_TCP_MESSAGE ? withRcode(reply(request, 0), SERVFAIL) : answer
}

export async function resolveHost(
  policy: Policy,
  hostname: string,
  transport: DnsTransport = networkTransport,
): Promise<{ ips: string[]; stripped: string[] }> {
  const literal = canonical(hostname.replace(/^\[|\]$/g, ""))
  const stripped: string[] = []
  if (literal) return { ips: [literal.toString()], stripped }
  const lookup = async (type: "A" | "AAAA", tcp: boolean): Promise<string[]> => {
    const query = dnsPacket.encode({
      type: "query",
      id: Math.floor(Math.random() * 65536),
      flags: dnsPacket.RECURSION_DESIRED,
      questions: [{ type, name: hostname }],
    })
    const raw = await dnsExchange(policy, query, tcp, transport, stripped)
    if (!raw) return []
    const response = dnsPacket.decode(raw)
    if ((response as { rcode?: string }).rcode === "SERVFAIL") {
      throw new ApiError(
        502,
        "dns_failed",
        `${hostname} could not be looked up: the DNS servers did not give an answer. A System Admin can check the DNS settings.`,
      )
    }
    if ((response as { flag_tc?: boolean }).flag_tc && !tcp) return lookup(type, true)
    return (response.answers ?? []).flatMap((record) => addressOf(record) ?? [])
  }
  const v4 = await lookup("A", false)
  return { ips: v4.length ? v4 : await lookup("AAAA", false), stripped }
}
