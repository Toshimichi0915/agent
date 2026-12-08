import dnsPacket from "dns-packet"
import { expect, test } from "vitest"

import { configSchema } from "../src/daemon/config.ts"
import { dnsExchange } from "../src/daemon/net/dns.ts"
import { buildPolicy } from "../src/daemon/net/firewall.ts"

function rawResponse(id: number): Buffer {
  const name = Buffer.concat([
    Buffer.from([63]),
    Buffer.alloc(63, 0xff),
    Buffer.from([7]),
    Buffer.from("example"),
    Buffer.from([3]),
    Buffer.from("com"),
    Buffer.from([0]),
  ])
  const header = Buffer.alloc(12)
  header.writeUInt16BE(id, 0)
  header.writeUInt16BE(0x8180, 2)
  header.writeUInt16BE(1, 4)
  header.writeUInt16BE(2, 6)
  const answer = (ip: number[]) => Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, ...ip])
  return Buffer.concat([header, name, Buffer.from([0, 1, 0, 1]), answer([93, 184, 216, 34]), answer([10, 0, 0, 1])])
}

test("an upstream answer that has to be filtered is still a decodable DNS message afterwards", async () => {
  const policy = buildPolicy(configSchema.parse({}).network, new Set(), { allow: "global" })
  const query = dnsPacket.encode({ type: "query", id: 7, flags: dnsPacket.RECURSION_DESIRED, questions: [{ type: "A", name: "x.example.com" }] })
  expect(() => dnsPacket.decode(rawResponse(7))).not.toThrow()

  const filtered = await dnsExchange(policy, query, false, async () => rawResponse(7))

  expect(() => dnsPacket.decode(filtered!)).not.toThrow()
})
