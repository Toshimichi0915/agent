import dnsPacket from "dns-packet"
import { expect, test } from "vitest"

import { webFetch } from "../src/daemon/engine/web.ts"
import { setProvider } from "../src/daemon/llm/index.ts"
import type { DnsTransport } from "../src/daemon/net/dns.ts"
import { engineWorld, say, serve } from "./engine-helpers.ts"

test("web_fetch never hands an internal-zone address to a reading service, even when the same name also resolves publicly", async () => {
  const w = engineWorld([say("done")])
  w.ctx.config.network.internal_dns_zones = [{ zone: "corp.example", resolver: "10.0.0.53" }]
  w.ctx.config.network.egress_allow_cidrs = [{ cidr: "10.0.0.0/8" }]
  setProvider(w.ctx, "search:exa", { apiKey: "exa-key", baseUrl: "http://151.101.1.1", readPages: true })
  const seen: string[] = []
  await serve(w.ctx, (req, res) => {
    seen.push(req.url!)
    res.writeHead(403).end()
  })
  const transport: DnsTransport = async (server, query) => {
    const q = dnsPacket.decode(query)
    const question = q.questions![0]!
    const internal = server.ip === "10.0.0.53"
    const answers = question.type === "A" ? [{ type: "A" as const, name: question.name, ttl: 60, data: internal ? "10.1.2.3" : "151.101.2.2" }] : []
    return dnsPacket.encode({ type: "response", id: q.id, flags: dnsPacket.RECURSION_DESIRED, questions: q.questions, answers })
  }
  w.ctx.runtime.egressOverrides = { ...w.ctx.runtime.egressOverrides, transport }
  await expect(webFetch(w.ctx, { allow: "global" }, "http://wiki.corp.example/secret-project?id=42", new AbortController().signal)).rejects.toThrow(
    "The server answered 403.",
  )
  expect(seen).toEqual(["/secret-project?id=42"])
})
