import { createServer, type IncomingMessage, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import dnsPacket, { type Answer } from "dns-packet"
import { afterEach, expect, test } from "vitest"

import { configSchema } from "../src/daemon/config.ts"
import { dnsExchange, resolveHost, type DnsServer, type DnsTransport } from "../src/daemon/net/dns.ts"
import { buildPolicy, type EgressScope } from "../src/daemon/net/firewall.ts"
import { Connections, createDispatcher, readCapped, safeFetch } from "../src/daemon/net/http.ts"

const servers: Server[] = []
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections()
    server.close()
  }
})

function network(extra: object = {}) {
  return configSchema.parse({ network: extra }).network
}

function fakeDns(records: Record<string, Answer[]>, log: { server: DnsServer; name: string; type: string; tcp: boolean }[] = []): DnsTransport {
  return async (server, query, tcp) => {
    const request = dnsPacket.decode(query)
    const question = request.questions![0]!
    log.push({ server, name: question.name, type: question.type, tcp })
    const answers = (records[`${server.ip}/${question.name}`] ?? records[question.name] ?? []).filter((r) => r.type === question.type || r.type === "CNAME")
    return dnsPacket.encode({ type: "response", id: request.id, questions: request.questions, answers })
  }
}

const a = (name: string, data: string): Answer => ({ type: "A", name, data, ttl: 60 })
const query = (name: string, type: "A" | "AAAA" | "TXT" | "SRV" | "CNAME" | "MX" = "A") =>
  dnsPacket.encode({ type: "query", id: 7, flags: dnsPacket.RECURSION_DESIRED, questions: [{ name, type }] })
const answersOf = (raw: Buffer | null) =>
  dnsPacket.decode(raw!).answers!.map((r) => `${r.type} ${"data" in r && typeof r.data === "string" ? r.data : ""}`.trim())

test("public names go to the configured resolvers and private answers are stripped", async () => {
  const log: { server: DnsServer }[] = []
  const transport = fakeDns({ "example.com": [a("example.com", "93.184.216.34"), a("example.com", "10.0.0.5"), a("example.com", "127.0.0.1")] }, log as never)
  const policy = buildPolicy(network(), new Set(), { allow: "global" })
  expect(answersOf(await dnsExchange(policy, query("example.com"), false, transport))).toEqual(["A 93.184.216.34"])
  expect(log[0]!.server).toEqual({ ip: "1.1.1.1", port: 53 })
})

test("a failing resolver falls through to the next, then to SERVFAIL", async () => {
  const policy = buildPolicy(network(), new Set(), { allow: "global" })
  const flaky: DnsTransport = async (server, q, tcp) => {
    if (server.ip === "1.1.1.1") throw new Error("timeout")
    return fakeDns({ "example.com": [a("example.com", "93.184.216.34")] })(server, q, tcp)
  }
  expect(answersOf(await dnsExchange(policy, query("example.com"), false, flaky))).toEqual(["A 93.184.216.34"])
  const dead: DnsTransport = async () => {
    throw new Error("timeout")
  }
  const failed = dnsPacket.decode((await dnsExchange(policy, query("example.com"), false, dead))!)
  expect(failed).toMatchObject({ id: 7, rcode: "SERVFAIL" })
  expect(await dnsExchange(policy, Buffer.from("garbage"), false, dead)).toBeNull()
})

test("internal zones use their resolver only when an allow rule is in effect", async () => {
  const net = network({ internal_dns_zones: [{ zone: "internal.corp", resolver: "10.0.0.53:5353" }], egress_allow_cidrs: [{ cidr: "10.20.0.0/16" }] })
  const records = {
    "10.0.0.53/db.internal.corp": [a("db.internal.corp", "10.20.1.1"), a("db.internal.corp", "10.99.1.1"), a("db.internal.corp", "169.254.169.254")],
    "db.internal.corp": [a("db.internal.corp", "151.101.1.1")],
  }
  const ask = async (scope: EgressScope, type: "A" | "TXT" | "MX" = "A") => {
    const log: { server: DnsServer }[] = []
    const answers = answersOf(await dnsExchange(buildPolicy(net, new Set(), scope), query("db.internal.corp", type), false, fakeDns(records, log as never)))
    return { answers, servers: log.map((l) => `${l.server.ip}:${l.server.port}`) }
  }
  expect(await ask({ allow: "global" })).toEqual({ answers: ["A 10.20.1.1"], servers: ["10.0.0.53:5353"] })
  expect(await ask({ allow: "none" })).toEqual({ answers: ["A 151.101.1.1"], servers: ["1.1.1.1:53"] })
  expect(await ask({ allow: "global" }, "TXT")).toEqual({ answers: [], servers: [] })
  expect(await ask({ allow: "global" }, "MX")).toEqual({ answers: [], servers: [] })
})

test("internal zone answers only carry allow-listed record types", async () => {
  const net = network({ internal_dns_zones: [{ zone: "corp", resolver: "10.0.0.53" }], egress_allow_cidrs: [{ cidr: "10.0.0.0/8" }] })
  const transport: DnsTransport = async (_server, q) => {
    const request = dnsPacket.decode(q)
    return dnsPacket.encode({
      type: "response",
      id: request.id,
      questions: request.questions,
      answers: [
        { type: "SRV", name: "_db._tcp.corp", data: { port: 5432, target: "db.corp", priority: 0, weight: 0 } },
        { type: "TXT", name: "_db._tcp.corp", data: "secret" },
      ],
      additionals: [a("db.corp", "10.1.1.1"), a("db.corp", "192.168.1.1")],
    })
  }
  const response = dnsPacket.decode((await dnsExchange(buildPolicy(net, new Set(), { allow: "global" }), query("_db._tcp.corp", "SRV"), false, transport))!)
  expect(response.answers!.map((r) => r.type)).toEqual(["SRV"])
  expect(response.additionals!.map((r) => (r as { data: string }).data)).toEqual(["10.1.1.1"])
})

test("host lookups return literals as-is and retry truncated answers over TCP", async () => {
  const policy = buildPolicy(network(), new Set(), { allow: "none" })
  expect((await resolveHost(policy, "[2606:4700::1111]")).ips).toEqual(["2606:4700::1111"])
  expect((await resolveHost(policy, "::ffff:8.8.8.8")).ips).toEqual(["8.8.8.8"])
  const seen: boolean[] = []
  const truncating: DnsTransport = async (_server, q, tcp) => {
    seen.push(tcp)
    const request = dnsPacket.decode(q)
    return dnsPacket.encode({
      type: "response",
      id: request.id,
      flags: tcp ? 0 : dnsPacket.TRUNCATED_RESPONSE,
      questions: request.questions,
      answers: tcp ? [a("big.example", "93.184.216.34")] : [],
    })
  }
  expect((await resolveHost(policy, "big.example", truncating)).ips).toEqual(["93.184.216.34"])
  expect(seen).toEqual([false, true])
})

function origin(handler: (req: IncomingMessage) => { status?: number; headers?: Record<string, string>; body?: string }) {
  const seen: { url: string; method: string; host: string; authorization?: string; body: string }[] = []
  const server = createServer(async (req, res) => {
    let body = ""
    for await (const chunk of req) body += chunk
    seen.push({ url: req.url!, method: req.method!, host: req.headers.host!, authorization: req.headers.authorization, body })
    const out = handler(req)
    res.writeHead(out.status ?? 200, out.headers).end(out.body ?? "ok")
  })
  servers.push(server)
  return new Promise<{ port: number; seen: typeof seen }>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve({ port: (server.address() as AddressInfo).port, seen })),
  )
}

function egress(routes: Record<string, number>, records: Record<string, Answer[]>, net = network(), scope: EgressScope = { allow: "none" }) {
  const state = { net }
  const connections = new Connections()
  const dialled: string[] = []
  const dispatcher = createDispatcher({
    policy: () => buildPolicy(state.net, new Set(), scope),
    connections,
    transport: fakeDns(records),
    route: (ip, port) => {
      dialled.push(`${ip}:${port}`)
      return { host: "127.0.0.1", port: routes[ip]! }
    },
  })
  return { dispatcher, connections, dialled, state }
}

test("requests dial the verified address and keep the original Host header", async () => {
  const site = await origin(() => ({ body: "hello" }))
  const { dispatcher, dialled } = egress({ "93.184.216.34": site.port }, { "example.com": [a("example.com", "10.0.0.1"), a("example.com", "93.184.216.34")] })
  const response = await safeFetch("http://example.com:8080/page", { dispatcher, redirects: { max: 5 } })
  expect(await response.text()).toBe("hello")
  expect(dialled).toEqual(["93.184.216.34:8080"])
  expect(site.seen[0]).toMatchObject({ host: "example.com:8080", url: "/page" })
})

test("private, loopback and unresolvable targets are refused before any connection", async () => {
  const { dispatcher, dialled } = egress(
    {},
    { "intranet.example": [a("intranet.example", "192.168.1.10")], "rebind.example": [a("rebind.example", "127.0.0.1")] },
  )
  for (const url of [
    "http://intranet.example/",
    "http://rebind.example/",
    "http://127.0.0.1/",
    "http://[::1]/",
    "http://169.254.169.254/latest/meta-data",
    "http://0x7f.1/",
    "http://[::ffff:10.0.0.1]/",
    "http://nowhere.example/",
    "http://93.184.216.34:53/",
  ])
    await expect(safeFetch(url, { dispatcher, redirects: { max: 5 } }), url).rejects.toThrow()
  expect(dialled).toEqual([])
  for (const url of ["file:///etc/passwd", "ftp://example.com/", "gopher://example.com/", "not a url"])
    await expect(safeFetch(url, { dispatcher, redirects: { max: 5 } })).rejects.toMatchObject({ code: "invalid_url" })
})

test("every redirect hop is re-validated", async () => {
  const site = await origin((req) => {
    if (req.url === "/internal") return { status: 302, headers: { location: "http://169.254.169.254/latest" } }
    if (req.url === "/scheme") return { status: 302, headers: { location: "file:///etc/passwd" } }
    if (req.url === "/loop") return { status: 302, headers: { location: "/loop" } }
    if (req.url === "/hop") return { status: 307, headers: { location: "http://other.example/landed" } }
    return { body: `landed ${req.url}` }
  })
  const records = { "example.com": [a("example.com", "93.184.216.34")], "other.example": [a("other.example", "151.101.1.20")] }
  const { dispatcher } = egress({ "93.184.216.34": site.port, "151.101.1.20": site.port }, records)
  const get = (path: string, redirects: { max: number; sameOrigin?: boolean } = { max: 5 }, headers?: Record<string, string>) =>
    safeFetch(`http://example.com${path}`, { dispatcher, redirects, headers })
  await expect(get("/internal")).rejects.toThrow()
  await expect(get("/scheme")).rejects.toMatchObject({ code: "invalid_url" })
  await expect(get("/loop")).rejects.toMatchObject({ code: "too_many_redirects" })
  await expect(get("/hop", { max: 0 })).rejects.toMatchObject({ code: "too_many_redirects" })
  await expect(get("/hop", { max: 3, sameOrigin: true })).rejects.toMatchObject({ code: "cross_origin_redirect" })
  expect(await (await get("/hop", { max: 5 }, { authorization: "Bearer secret" })).text()).toBe("landed /landed")
  expect(site.seen.at(-1)).toMatchObject({ host: "other.example", authorization: undefined })
  expect(site.seen.at(-2)).toMatchObject({ host: "example.com", authorization: "Bearer secret" })
})

test("a 303 turns a POST into a GET, a 307 replays it", async () => {
  const site = await origin((req) => {
    if (req.url === "/see-other") return { status: 303, headers: { location: "/done" } }
    if (req.url === "/replay") return { status: 307, headers: { location: "/done" } }
    return {}
  })
  const { dispatcher } = egress({ "93.184.216.34": site.port }, { "example.com": [a("example.com", "93.184.216.34")] })
  const post = (path: string) =>
    safeFetch(`http://example.com${path}`, { dispatcher, method: "POST", body: "payload", headers: { "content-type": "text/plain" }, redirects: { max: 5 } })
  await post("/see-other")
  expect(site.seen.at(-1)).toMatchObject({ method: "GET", body: "" })
  await post("/replay")
  expect(site.seen.at(-1)).toMatchObject({ method: "POST", body: "payload" })
})

test("open connections are reset as soon as the policy stops permitting them", async () => {
  const site = await origin(() => ({ body: "x".repeat(10) }))
  const allow = network({ egress_allow_cidrs: [{ cidr: "10.20.0.0/16" }] })
  const { dispatcher, connections, state } = egress({ "10.20.1.1": site.port }, {}, allow, { allow: "global" })
  await (await safeFetch("http://10.20.1.1/", { dispatcher, redirects: { max: 0 } })).text()
  expect(connections.size).toBe(1)
  connections.reevaluate()
  expect(connections.size).toBe(1)
  state.net = network({ egress_allow_cidrs: [{ cidr: "10.20.0.0/16" }], egress_deny_cidrs: ["10.20.1.0/24"] })
  connections.reevaluate()
  expect(connections.size).toBe(0)
  await expect(safeFetch("http://10.20.1.1/", { dispatcher, redirects: { max: 0 } })).rejects.toMatchObject({ code: "egress_blocked" })
})

test("downloads stop at the byte cap", async () => {
  const site = await origin(() => ({ body: "y".repeat(100_000) }))
  const { dispatcher } = egress({ "93.184.216.34": site.port }, { "example.com": [a("example.com", "93.184.216.34")] })
  const capped = await readCapped(await safeFetch("http://example.com/", { dispatcher, redirects: { max: 0 } }), 4096)
  expect([capped.data.length, capped.truncated]).toEqual([4096, true])
  const whole = await readCapped(await safeFetch("http://example.com/", { dispatcher, redirects: { max: 0 } }), 1_000_000)
  expect([whole.data.length, whole.truncated]).toEqual([100_000, false])
})
