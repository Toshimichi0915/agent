import { createServer } from "node:https"
import type { AddressInfo } from "node:net"
import { getCACertificates, setDefaultCACertificates } from "node:tls"
import dnsPacket from "dns-packet"
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest"

import { ApiError } from "../src/daemon/errors.ts"
import { domainOf, newDomain, saveDomain } from "../src/daemon/relay/domains.ts"
import { beginEnrollment, completeEnrollment } from "../src/daemon/relay/store.ts"
import { previewCloudflare } from "../src/daemon/web/sites.ts"
import type { CloudflarePlan, CloudflareRecord } from "../src/shared/model.ts"
import { client, ORIGIN } from "./client.ts"
import { createFakeCa, type Issued } from "./fake-ca.ts"
import { addWebSite, testContext, world } from "./helpers.ts"
import { cleanup } from "./vm-helpers.ts"

const TOKEN = "cfut_example-token-0001"
const EDGE = { cname_target: "edge.relay.dev", ipv4: ["198.51.100.1"], ipv6: ["2001:db8::1"], acme_account_uri: null, caa_identities: [] }
const DOMAIN = "mybrand.dev"

type Stored = CloudflareRecord & { id: string }
type Batch = { deletes: { id: string }[]; posts: (CloudflareRecord & { ttl: number })[] }

const trusted = getCACertificates("default")
let issued: Issued
beforeAll(async () => {
  const ca = await createFakeCa()
  issued = await ca.issue("api.cloudflare.com")
  setDefaultCACertificates([...trusted, ca.cert])
})
afterAll(() => setDefaultCACertificates(trusted))
afterEach(() => void vi.restoreAllMocks())

async function cloudflareWorld({ domain = DOMAIN, www = false, targets = EDGE as object | null, base = "demo.hortus.app" } = {}) {
  const people = world(testContext())
  const { ctx, teamWs, alice } = people
  ctx.config.console.base_url = ORIGIN
  ctx.config.web.base_domain = base
  Object.assign(ctx.config.relay, { enabled: true, endpoint: "relay.hortus.me" })
  const policy = { custom_domains_allowed: true, edge_dns_targets: targets } as never
  completeEnrollment(ctx, beginEnrollment(ctx, "relay.hortus.me", null), { instanceId: "demo", consoleHost: "demo.hortus.me", webBaseDomain: base, policy })
  const checkDomain = vi.fn(async () => {})
  const relay = { current: { capabilities: new Set(["custom_domains", "l7_public_edge"]) } as object | null, checkDomain, routesChanged() {} }
  ctx.runtime.relay = relay as never
  const site = addWebSite(ctx, teamWs, { name: "Shop", subdomain: "shop", visibility: "public" })
  saveDomain(ctx, newDomain({ site_id: site, domain, www_redirect: www ? 1 : 0 }, "pending_dns"))

  const cloudflare = {
    zones: [{ id: "z1", name: DOMAIN, status: "active", type: "full" }],
    records: [] as Stored[],
    requests: [] as { method: string; path: string; authorization?: string; body?: Batch }[],
    perPage: 100,
    beforeAnswer: (() => undefined) as (path: string) => { status: number; body: unknown } | "hang up" | undefined,
  }
  let ids = 0
  const put = (type: string, name: string, content: string, proxied = false) => cloudflare.records.push({ id: `r${++ids}`, type, name, content, proxied })
  const server = createServer(issued, async (req, res) => {
    const url = new URL(req.url!, "https://api.cloudflare.com")
    let text = ""
    for await (const chunk of req) text += chunk
    const body = text ? (JSON.parse(text) as Batch) : undefined
    cloudflare.requests.push({ method: req.method!, path: url.pathname, authorization: req.headers.authorization, body })
    const special = cloudflare.beforeAnswer(url.pathname)
    if (special === "hang up") return void req.socket.destroy()
    const send = (status: number, answer: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(answer))
    if (special) return send(special.status, special.body)
    if (url.pathname === "/client/v4/zones") {
      return send(200, { success: true, errors: [], result: cloudflare.zones.filter(({ name }) => name === url.searchParams.get("name")) })
    }
    if (body) {
      const deleted = body.deletes.map(({ id }) => id)
      cloudflare.records = cloudflare.records.filter(({ id }) => !deleted.includes(id))
      for (const { type, name, content, proxied } of body.posts) put(type, name, content, proxied)
      return send(200, { success: true, errors: [], result: {} })
    }
    const found = cloudflare.records.filter(({ name }) => name === url.searchParams.get("name.exact"))
    const page = Number(url.searchParams.get("page"))
    const result = found.slice((page - 1) * cloudflare.perPage, page * cloudflare.perPage)
    send(200, { success: true, errors: [], result, result_info: { total_pages: Math.ceil(found.length / cloudflare.perPage) } })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  cleanup(() => {
    server.closeAllConnections()
    server.close()
  })
  ctx.runtime.egressOverrides = {
    route: () => ({ host: "127.0.0.1", port: (server.address() as AddressInfo).port }),
    transport: async (_server, query) => {
      const { id, questions } = dnsPacket.decode(query)
      const { name, type } = questions![0]!
      return dnsPacket.encode({ type: "response", id, questions, answers: type === "A" ? [{ type: "A", name, ttl: 60, data: "104.16.0.1" }] : [] })
    },
  }

  const post = async (step: "preview" | "apply", body: object, user = alice) => {
    const response = await client(ctx, user)("POST", `/api/web-sites/${site}/domain/cloudflare/${step}`, body)
    const answer = (await response.json()) as any
    return response.ok ? answer : { status: response.status, ...answer.error }
  }
  const preview = (token = TOKEN, user = alice) => post("preview", { token }, user)
  const apply = (plan: CloudflarePlan) => post("apply", { token: TOKEN, planHash: plan.hash })
  const proof = () => preview().then((plan: CloudflarePlan) => [...plan.keep, ...plan.create].find(({ type }) => type === "TXT")!.content)
  const batches = () => cloudflare.requests.filter(({ method }) => method === "POST")
  return { ...people, relay, checkDomain, site, cloudflare, put, preview, apply, proof, batches }
}

const short = (records: CloudflareRecord[]) => records.map(({ type, name, content }) => `${type} ${name} ${content}`)
const traffic = (plan: CloudflarePlan) => short(plan.create.filter(({ type }) => type !== "TXT"))

describe("the planned records", () => {
  test("an empty zone gets the proof, a CNAME to the Relay also at its top, and www while the redirect is on", async () => {
    const { preview } = await cloudflareWorld({ www: true })
    const plan = await preview()
    expect(plan).toMatchObject({ zoneName: DOMAIN, keep: [], remove: [] })
    expect(short(plan.create)).toEqual([
      expect.stringMatching(/^TXT _hortus-verify\.mybrand\.dev hortus-verify=[\w-]+$/),
      "CNAME mybrand.dev edge.relay.dev",
      "CNAME www.mybrand.dev mybrand.dev",
    ])
    expect(plan.create.every(({ proxied }: CloudflareRecord) => !proxied)).toBe(true)
  })

  test("only address records at the domain and former proofs are replaced, and correct records are kept", async () => {
    const w = await cloudflareWorld()
    const proof = await w.proof()
    w.put("TXT", `_hortus-verify.${DOMAIN}`, `"${proof}"`)
    w.put("TXT", `_hortus-verify.${DOMAIN}`, '"hortus-verify=old"')
    w.put("TXT", `_hortus-verify.${DOMAIN}`, '"something else"')
    w.put("CNAME", DOMAIN, "edge.relay.dev", true)
    w.put("A", DOMAIN, "203.0.113.7")
    w.put("HTTPS", DOMAIN, "1 . alpn=h3")
    for (const type of ["MX", "NS", "CAA", "TXT"]) w.put(type, DOMAIN, "untouched")
    w.put("CNAME", `www.${DOMAIN}`, "elsewhere.dev")
    w.put("A", `*.${DOMAIN}`, "203.0.113.8")
    const plan = await w.preview()
    expect(short(plan.keep)).toEqual([`TXT _hortus-verify.${DOMAIN} ${proof}`])
    expect(short(plan.remove)).toEqual([
      `TXT _hortus-verify.${DOMAIN} hortus-verify=old`,
      `CNAME ${DOMAIN} edge.relay.dev`,
      `A ${DOMAIN} 203.0.113.7`,
      `HTTPS ${DOMAIN} 1 . alpn=h3`,
    ])
    expect(short(plan.create)).toEqual([`CNAME ${DOMAIN} edge.relay.dev`])
  })

  test("a name below the top of the zone that has other records gets the Relay's IP addresses", async () => {
    const w = await cloudflareWorld({ domain: `shop.${DOMAIN}`, www: true })
    w.put("MX", `shop.${DOMAIN}`, "mx.mail.dev")
    expect(traffic(await w.preview())).toEqual([`A shop.${DOMAIN} 198.51.100.1`, `AAAA shop.${DOMAIN} 2001:db8::1`, `CNAME www.shop.${DOMAIN} shop.${DOMAIN}`])
  })

  test("the web apps' own domain gets a CNAME only at the top of its zone", async () => {
    const below = await cloudflareWorld({ domain: `apps.${DOMAIN}`, base: `apps.${DOMAIN}` })
    expect(traffic(await below.preview())).toEqual([`A apps.${DOMAIN} 198.51.100.1`, `AAAA apps.${DOMAIN} 2001:db8::1`])
    const top = await cloudflareWorld({ base: DOMAIN })
    expect(traffic(await top.preview())).toEqual([`CNAME ${DOMAIN} edge.relay.dev`])
  })

  test("without a CNAME target the IP addresses are used, and without either nothing is planned", async () => {
    const onlyIps = await cloudflareWorld({ targets: { ...EDGE, cname_target: null } })
    expect(traffic(await onlyIps.preview())).toEqual([`A ${DOMAIN} 198.51.100.1`, `AAAA ${DOMAIN} 2001:db8::1`])
    const nothing = await cloudflareWorld({ targets: null })
    expect(await nothing.preview()).toMatchObject({ status: 409, code: "cloudflare_no_target" })
  })

  test("records on later pages count too", async () => {
    const w = await cloudflareWorld()
    w.cloudflare.perPage = 1
    for (const ip of ["203.0.113.1", "203.0.113.2", "203.0.113.3"]) w.put("A", DOMAIN, ip)
    expect((await w.preview()).remove).toHaveLength(3)
  })
})

describe("the zone", () => {
  test("is the longest active, full one that the token can see", async () => {
    const w = await cloudflareWorld({ domain: `a.shop.${DOMAIN}` })
    w.cloudflare.zones.push({ id: "z2", name: `a.shop.${DOMAIN}`, status: "pending", type: "full" })
    w.cloudflare.zones.push({ id: "z3", name: `shop.${DOMAIN}`, status: "active", type: "full" })
    expect((await w.preview()).zoneName).toBe(`shop.${DOMAIN}`)
    w.cloudflare.zones[2]!.type = "partial"
    expect((await w.preview()).zoneName).toBe(DOMAIN)
    w.cloudflare.zones = []
    expect(await w.preview()).toMatchObject({ status: 409, code: "cloudflare_no_zone" })
  })
})

describe("applying", () => {
  test("saves the reviewed changes in one request, then has the Relay check the domain", async () => {
    const w = await cloudflareWorld()
    w.put("A", DOMAIN, "203.0.113.7", true)
    const plan = await w.preview()
    expect(w.batches()).toEqual([])
    expect(await w.apply(plan)).toEqual({ plan, checkProblem: null })
    const [batch, ...more] = w.batches()
    expect(more).toEqual([])
    expect(batch).toMatchObject({ path: "/client/v4/zones/z1/dns_records/batch", authorization: `Bearer ${TOKEN}` })
    expect(batch!.body!.deletes).toEqual([{ id: "r1" }])
    expect(batch!.body!.posts).toEqual([
      { type: "TXT", name: `_hortus-verify.${DOMAIN}`, content: expect.stringMatching(/^"hortus-verify=[\w-]+"$/), proxied: false, ttl: 1 },
      { type: "CNAME", name: DOMAIN, content: "edge.relay.dev", proxied: false, ttl: 1 },
    ])
    expect(w.checkDomain).toHaveBeenCalledExactlyOnceWith(w.site, DOMAIN)

    const again = await w.preview()
    expect(again).toMatchObject({ remove: [], create: [] })
    await w.apply(again)
    expect(w.batches()).toHaveLength(1)
    expect(w.checkDomain).toHaveBeenCalledTimes(2)
  })

  test("changes nothing if the records changed since the review, and answers with the new plan", async () => {
    const w = await cloudflareWorld()
    const plan = await w.preview()
    w.put("AAAA", DOMAIN, "2001:db8:99::7")
    const refused = await w.apply(plan)
    expect(refused).toMatchObject({ status: 409, code: "cloudflare_plan_changed" })
    expect(short(refused.details.plan.remove)).toEqual([`AAAA ${DOMAIN} 2001:db8:99::7`])
    expect(w.batches()).toEqual([])
    expect((await w.apply(refused.details.plan)).checkProblem).toBe(null)
  })

  test("changes nothing if the custom domain is replaced while hortus reads the records", async () => {
    const w = await cloudflareWorld()
    const plan = await w.preview()
    w.cloudflare.beforeAnswer = () => void saveDomain(w.ctx, { ...domainOf(w.ctx, w.site)!, domain: "other.dev" })
    expect(await w.apply(plan)).toMatchObject({ status: 409, code: "conflict" })
    expect(w.batches()).toEqual([])
  })

  test("a DNS check that can't run doesn't make the setup fail", async () => {
    const w = await cloudflareWorld()
    w.checkDomain.mockRejectedValue(new ApiError(429, "rate_limited", "Try again in a few seconds."))
    expect(await w.apply(await w.preview())).toMatchObject({ checkProblem: "Try again in a few seconds." })
  })

  test("an unanswered write has an unknown outcome, while a refused one changed nothing", async () => {
    const w = await cloudflareWorld()
    const plan = await w.preview()
    const onWrite = (answer: { status: number; body: unknown } | "hang up") => (path: string) => (path.endsWith("/batch") ? answer : undefined)
    w.cloudflare.beforeAnswer = onWrite("hang up")
    expect(await w.apply(plan)).toMatchObject({ status: 504, code: "cloudflare_outcome_unknown" })
    w.cloudflare.beforeAnswer = onWrite({ status: 502, body: "bad gateway" })
    expect(await w.apply(plan)).toMatchObject({ status: 504, code: "cloudflare_outcome_unknown" })
    w.cloudflare.beforeAnswer = onWrite({ status: 403, body: { success: false, errors: [{ code: 10000, message: "Authentication error" }] } })
    expect(await w.apply(plan)).toMatchObject({ status: 502, code: "cloudflare_error", message: expect.stringContaining("Authentication error (code 10000)") })
    expect(w.checkDomain).not.toHaveBeenCalled()
  })
})

describe("the token", () => {
  test("is never repeated in an answer or a log, nor stored", async () => {
    const logs = (["log", "warn", "error"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => {}))
    const w = await cloudflareWorld()
    await w.apply(await w.preview())
    w.cloudflare.beforeAnswer = () => ({ status: 400, body: { success: false, errors: [{ code: 1000, message: `Invalid token ${TOKEN}` }] } })
    const refused = await w.preview()
    expect(refused).toMatchObject({ code: "cloudflare_error", message: expect.stringContaining("Invalid token …") })
    expect(JSON.stringify([refused, logs.map(({ mock }) => mock.calls)])).not.toContain(TOKEN)
    expect(w.ctx.db.raw.serialize().includes(TOKEN)).toBe(false)
  })

  test("isn't sent anywhere if it is a Global API Key or not a token at all", async () => {
    const w = await cloudflareWorld()
    expect(await w.preview("0123456789abcdef0123456789abcdef01234")).toMatchObject({ status: 400, code: "cloudflare_global_key" })
    expect(await w.preview("two words")).toMatchObject({ status: 400, code: "invalid" })
    expect(w.cloudflare.requests).toEqual([])
  })
})

describe("who may set DNS up, and when", () => {
  test("only Workspace Admins, with a connected Relay and a domain that is on", async () => {
    const w = await cloudflareWorld()
    expect((await w.preview(TOKEN, w.bob)).status).toBeGreaterThanOrEqual(403)
    w.relay.current = null
    expect(await w.preview()).toMatchObject({ status: 503 })
    w.relay.current = { capabilities: new Set(["custom_domains"]) }
    for (const status of ["paused_manually", "blocked", "error"] as const) {
      saveDomain(w.ctx, { ...domainOf(w.ctx, w.site)!, status })
      expect(await w.preview()).toMatchObject({ status: 409 })
    }
    expect(w.cloudflare.requests).toEqual([])
  })

  test("not for a domain that hortus itself uses by now", async () => {
    const w = await cloudflareWorld()
    w.ctx.config.console.base_url = `http://${DOMAIN}`
    await expect(previewCloudflare(w.ctx, w.alice, w.site, TOKEN)).rejects.toMatchObject({ status: 400 })
    expect(w.cloudflare.requests).toEqual([])
  })
})
