import dnsPacket from "dns-packet"
import { expect, test } from "vitest"

import { configSchema } from "../src/daemon/config.ts"
import type { DnsTransport } from "../src/daemon/net/dns.ts"
import { buildPolicy } from "../src/daemon/net/firewall.ts"
import { Connections, createDispatcher, safeFetch } from "../src/daemon/net/http.ts"

const privateAnswer: DnsTransport = async (_server, query) => {
  const request = dnsPacket.decode(query)
  const answers = request.questions![0]!.type === "A" ? [{ type: "A" as const, name: request.questions![0]!.name, ttl: 60, data: "10.1.2.3" }] : []
  return dnsPacket.encode({ type: "response", id: request.id, questions: request.questions, answers })
}

test("a hostname that resolves only to a private address is reported as not_public in plain words, not as having no address", async () => {
  const network = configSchema.parse({}).network
  const dispatcher = createDispatcher({
    policy: () => buildPolicy(network, new Set(), { allow: "none" }),
    connections: new Connections(),
    transport: privateAnswer,
  })
  const error = await safeFetch("http://intranet.example.com/", { dispatcher, redirects: { max: 0 } }).catch((e: Error) => e)
  expect(error).toMatchObject({ code: "egress_blocked", details: { reason: "not_public" } })
  expect((error as Error).message).toBe(
    "Connection to intranet.example.com:80 is not allowed: it is a private or internal address, and a System Admin has not added it to the egress allow list.",
  )
})

test("a hostname with no address at all says so", async () => {
  const network = configSchema.parse({}).network
  const empty: DnsTransport = async (_server, query) =>
    dnsPacket.encode({ type: "response", id: dnsPacket.decode(query).id, questions: dnsPacket.decode(query).questions, answers: [] })
  const dispatcher = createDispatcher({ policy: () => buildPolicy(network, new Set(), { allow: "none" }), connections: new Connections(), transport: empty })
  const error = await safeFetch("http://nowhere.example.com/", { dispatcher, redirects: { max: 0 } }).catch((e: Error) => e)
  expect(error).toMatchObject({ code: "egress_blocked", details: { reason: "no_address" } })
  expect((error as Error).message).toBe("Connection to nowhere.example.com:80 is not allowed: that name does not resolve to an address.")
})
