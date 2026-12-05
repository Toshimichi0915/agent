import dnsPacket from "dns-packet"
import { expect, test } from "vitest"

import { configSchema } from "../src/daemon/config.ts"
import { guestDnsExchange, type DnsTransport } from "../src/daemon/net/dns.ts"
import { buildPolicy } from "../src/daemon/net/firewall.ts"

test("only standard QUERY messages are forwarded; a guest DNS UPDATE never reaches the internal zone resolver", async () => {
  const network = configSchema.parse({
    network: { internal_dns_zones: [{ zone: "internal.corp", resolver: "10.0.0.53" }], egress_allow_cidrs: [{ cidr: "10.20.0.0/16" }] },
  }).network
  const policy = buildPolicy(network, new Set(), { allow: "global" })
  const forwarded: Buffer[] = []
  const transport: DnsTransport = async (_server, query) => {
    forwarded.push(query)
    return dnsPacket.encode({ type: "response", id: dnsPacket.decode(query).id, questions: dnsPacket.decode(query).questions, answers: [] })
  }
  const update = dnsPacket.encode({
    type: "query",
    id: 9,
    flags: 5 << 11,
    questions: [{ type: "A", name: "internal.corp" }],
    authorities: [{ type: "A", name: "www.internal.corp", ttl: 60, data: "151.101.1.1" }],
  })
  await guestDnsExchange(policy, update, false, transport)
  expect(forwarded).toEqual([])
})
