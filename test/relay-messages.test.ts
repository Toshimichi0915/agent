import { expect, test } from "vitest"
import type { z } from "zod"

import { encodeControl, ProtocolViolation } from "../src/daemon/relay/frames.ts"
import * as grammar from "../src/daemon/relay/grammar.ts"
import * as messages from "../src/daemon/relay/messages.ts"

const { parseBody, parsePolicy } = messages
const MAX = Number.MAX_SAFE_INTEGER
const times = <T>(count: number, make: (i: number) => T) => Array.from({ length: count }, (_, i) => make(i))
const hostOf = (length: number) =>
  "a"
    .repeat(length)
    .replace(/a{64}(?=a)/g, `${"a".repeat(63)}.`)
    .slice(0, length)

const PLAN = { plan: "paid", max_web_sites: 5, allow_public_sites: true }
const SITE = { site_id: "site_1" }
const CHECKED = "2026-12-17T10:00:00Z"
const violates = (schema: z.ZodType, body: object) => expect(() => parseBody(schema, body), JSON.stringify(body)).toThrow(ProtocolViolation)

test.each<[string, z.ZodType, string[], unknown[]]>([
  [
    "host name",
    grammar.hostName,
    ["a", "localhost", "a-b.1c.example", "xn--bcher-kva.example", hostOf(253), "1.2.3.4a"],
    ["", "A.example", "-a.example", "a-.example", "a..b", ".a", "a.", "a_b.example", "192.0.2.1", "a.123", hostOf(254), `${"a".repeat(64)}.b`, "a\n", null],
  ],
  ["label", grammar.label, ["a", "0", "a-b", "a".repeat(63)], ["", "a".repeat(64), "-a", "a-", "A", "a.b", "a_b", 1]],
  [
    "dns name",
    grammar.dnsName,
    ["_acme-challenge.example.com", "a_b.example", "example"],
    ["", "_acme-challenge.1", "A.example", "-a.example", `_hortus-verify.${hostOf(239)}`],
  ],
  ["site_id", grammar.siteId, ["site_Ab-9", "a".repeat(36)], ["", "a".repeat(37), "a.b", "a b"]],
  ["id", grammar.id, ["relay-tyo-01", "A._-9", "a".repeat(64)], ["", "a".repeat(65), "a+b", "é"]],
  ["version", grammar.version, ["10.0.0", "1.2+build_3-rc", "a".repeat(64)], ["", "a".repeat(65), "1 2"]],
  ["token", grammar.token, ["a", "rolling_deploy", "a-b", "0".repeat(64)], ["", "_a", "-a", "A", "a".repeat(65), "a.b"]],
  ["code", grammar.code, ["a", "quota_exceeded", "a".repeat(32)], ["", "_a", "A", "a-b", "a".repeat(33)]],
  [
    "timestamp",
    grammar.timestamp,
    [CHECKED, "2024-02-29T23:59:59.123456789Z"],
    [
      "2026-12-17T10:00Z",
      "2026-02-30T10:00:00Z",
      "2026-12-17T24:00:00Z",
      "2026-12-17T10:00:00+00:00",
      "2026-12-17 10:00:00Z",
      "2026-12-17T10:00:00.1234567890Z",
    ],
  ],
  [
    "url",
    grammar.url,
    ["https://billing.example/upgrade?x=%22#a", `https://a.example/${"a".repeat(2030)}`],
    [
      "http://a.example",
      "https://",
      "https:///a",
      "https:a.example",
      "//a.example",
      "/a",
      'https://a.example/"',
      "https://a.example/\\",
      "https://\\a.example",
      "https://a.example/ b",
      "https://a.example/é",
      `https://a.example/${"a".repeat(2031)}`,
    ],
  ],
  [
    "ip",
    grammar.ip,
    ["192.0.2.1", "2001:db8::1", "2001:db8:0:1:1:1:1:1", "::ffff:192.0.2.1", "::"],
    ["192.0.2", "192.0.2.256", "192.0.02.1", "2001:DB8::1", "2001:db8:0:0:0:0:0:1", "fe80::1%eth0", "[::1]", "1.2.3.4:5", "a.example"],
  ],
  ["text", grammar.text, ["", "Ünïcode 日本", "é".repeat(128)], [`${"é".repeat(128)}a`, "a\nb", "\u007f", "\u0085", " ", "‮", "⁦", "؜", "\ud800"]],
  ["hex", grammar.hex(32), ["ab".repeat(32)], ["AB".repeat(32), "ab".repeat(31), "ab".repeat(33), "zz".repeat(32)]],
  ["integer", grammar.integer, [], [-1, 1.5, MAX + 1, "1", NaN]],
])("a value of type %s is checked against its rules", (_name, schema, good, bad) => {
  for (const value of good) expect(schema.safeParse(value).success, JSON.stringify(value)).toBe(true)
  for (const value of bad) expect(schema.safeParse(value).success, JSON.stringify(value)).toBe(false)
})

test("integers go from 0 to 2^53 - 1, and base64url values have exactly the length asked for and no padding", () => {
  expect(grammar.integer.safeParse(0).success && grammar.integer.safeParse(MAX).success).toBe(true)
  const nonce = Buffer.alloc(32, 0xfb)
  expect(grammar.base64url(32).parse(nonce.toString("base64url"))).toEqual(nonce)
  for (const bad of [`${nonce.toString("base64url")}=`, nonce.toString("base64"), "", nonce.toString("base64url").slice(1), `${"A".repeat(42)}B`]) {
    expect(grammar.base64url(32).safeParse(bad).success, bad).toBe(false)
  }
})

test("text the daemon sends is cut to 256 bytes between characters and has spaces instead of forbidden characters", () => {
  expect(grammar.cleanText("line 1\nline 2 ‮abc\ud800")).toBe("line 1 line 2  abc ")
  expect(grammar.cleanText(`a${"日".repeat(200)}`)).toBe(`a${"日".repeat(85)}`)
  expect(grammar.cleanText(`${"a".repeat(254)}😀`)).toBe("a".repeat(254))
  expect(grammar.text.safeParse(grammar.cleanText("\u0000😀".repeat(500))).success).toBe(true)
})

test("a Host header is compared in lowercase, without a port and without one final dot", () => {
  for (const host of ["Demo.Example", "demo.example:443", "demo.example:99999", "demo.example:", "demo.example.", "demo.example.:8443"]) {
    expect(grammar.canonicalHost(host), host).toBe("demo.example")
  }
  for (const host of ["", ":443", "demo.example:443:443", "demo.example:123456", "demo.example:x", "demo.example..", "192.0.2.1", "[::1]:443", "a b", "a@b"]) {
    expect(grammar.canonicalHost(host), host).toBeNull()
  }
})

test("a policy with only its required members gets the defaults, and null means the same as left out", () => {
  const defaults = {
    ...PLAN,
    custom_domains_allowed: false,
    max_custom_domains: 0,
    grace_until: null,
    upgrade_url: null,
    blocked_sni: [],
    blocked_domains: [],
    edge_dns_targets: null,
  }
  expect(parsePolicy(PLAN, false)).toEqual(defaults)
  const nulls = Object.fromEntries(Object.keys(defaults).map((key) => [key, null]))
  expect(parsePolicy({ ...nulls, ...PLAN, unknown: 1 }, false)).toEqual(defaults)
})

test("a policy without a required member, or with one of the wrong type, is a protocol violation", () => {
  for (const change of [
    { plan: undefined },
    { plan: null },
    { max_web_sites: undefined },
    { max_web_sites: -1 },
    { max_web_sites: "5" },
    { allow_public_sites: null },
    { allow_public_sites: 1 },
    { custom_domains_allowed: "yes" },
    { max_custom_domains: 1.5 },
  ]) {
    expect(() => parsePolicy({ ...PLAN, ...change }, false), JSON.stringify(change)).toThrow(ProtocolViolation)
  }
})

test("a plan the daemon doesn't know, or that breaks its type, counts as paid", () => {
  for (const plan of ["enterprise", "NOT A CODE", "", 3, {}]) expect(parsePolicy({ ...PLAN, plan }, false).plan).toBe("paid")
  for (const plan of ["free", "oss"]) expect(parsePolicy({ ...PLAN, plan }, false).plan).toBe(plan)
})

test("invalid optional policy members count as absent instead of ending the connection", () => {
  const policy = (members: object) => parsePolicy({ ...PLAN, ...members }, false)
  expect(policy({ grace_until: "tomorrow", upgrade_url: "http://a.example" })).toMatchObject({ grace_until: null, upgrade_url: null })
  for (const targets of ["relay", 1, [], true]) expect(policy({ edge_dns_targets: targets }).edge_dns_targets, JSON.stringify(targets)).toBeNull()
  for (const caa of ["ca.example", ["ca.example", "NOT VALID"], times(5, () => "ca.example"), 1]) {
    expect(policy({ edge_dns_targets: { caa_identities: caa } }).edge_dns_targets!.caa_identities).toEqual([])
  }
  expect(policy({ edge_dns_targets: { cname_target: "-", ipv4: "8.8.8.8", ipv6: 6, acme_account_uri: "x" } }).edge_dns_targets).toEqual({
    cname_target: null,
    ipv4: [],
    ipv6: [],
    acme_account_uri: null,
    caa_identities: [],
  })
  expect(policy({ blocked_sni: "all", blocked_domains: {} })).toMatchObject({ blocked_sni: [], blocked_domains: [] })
})

test("broken entries of the block lists are dropped, and only the first 256 and 48 good ones are used", () => {
  const policy = parsePolicy(
    {
      ...PLAN,
      blocked_sni: [{ subdomain: "BAD", reason: "abuse" }, { subdomain: "a" }, null, ...times(300, (i) => ({ subdomain: `s${i}`, reason: "abuse" }))],
      blocked_domains: ["a.example", { domain: "a.example", reason: "Not A Token" }, ...times(60, (i) => ({ domain: `d${i}.example`, reason: "abuse" }))],
    },
    false,
  )
  expect(policy.blocked_sni).toEqual(times(256, (i) => ({ subdomain: `s${i}`, reason: "abuse" })))
  expect(policy.blocked_domains).toEqual(times(48, (i) => ({ domain: `d${i}.example`, reason: "abuse" })))
})

test("only public addresses of the right family are taken as the relay's, at most 8 of each, unless private ones are allowed", () => {
  const edge_dns_targets = {
    ipv4: ["10.0.0.1", "127.0.0.1", "169.254.1.1", "2606:4700::1", "nope", 4, ...times(9, (i) => `8.8.8.${i}`)],
    ipv6: ["::1", "fe80::1", "fd00::1", "::ffff:8.8.8.8", "8.8.8.8", ...times(9, (i) => `2606:4700::${i + 1}`)],
  }
  expect(parsePolicy({ ...PLAN, edge_dns_targets }, false).edge_dns_targets).toMatchObject({
    ipv4: times(8, (i) => `8.8.8.${i}`),
    ipv6: times(8, (i) => `2606:4700::${i + 1}`),
  })
  const all = parsePolicy({ ...PLAN, edge_dns_targets }, true).edge_dns_targets!
  expect(all.ipv4.slice(0, 4)).toEqual(["10.0.0.1", "127.0.0.1", "169.254.1.1", "8.8.8.0"])
  expect(all.ipv6.slice(0, 3)).toEqual(["::1", "fe80::1", "fd00::1"])
})

test("a challenge needs a 32-byte nonce, and one for another protocol is told apart from a broken one", () => {
  const challenge = { protocol: "hrp/1", nonce: "oKGio6SlpqeoqaqrrK2ur7CxsrO0tba3uLm6u7y9vr8", relay_id: "relay-tyo-01", server_time: 1765180800 }
  expect(parseBody(messages.authChallenge, challenge)!.nonce).toHaveLength(32)
  expect(parseBody(messages.authChallenge, { protocol: "hrp/2" })).toBeNull()
  for (const change of [{ protocol: undefined }, { nonce: "oKGi" }, { relay_id: "a b" }, { server_time: "now" }]) {
    violates(messages.authChallenge, { ...challenge, ...change })
  }
})

const AUTH_OK = { instance_id: "demo", console_host: "demo.hortus.me", capabilities: ["tls_alpn01"], max_concurrent_streams: 512, heartbeat_interval_s: 15 }

test("AUTH_OK keeps only known capabilities, and its stream limit and heartbeat interval must be in range", () => {
  const ok = parseBody(messages.authOk, { ...AUTH_OK, web_base_domain: null, capabilities: ["l7_public_edge", "NOT VALID!", "quic_datagrams", "tls_alpn01"] })
  expect(ok).toMatchObject({ web_base_domain: null, capabilities: ["tls_alpn01", "l7_public_edge"] })
  expect(parseBody(messages.authOk, { ...AUTH_OK, capabilities: null }).capabilities).toEqual([])
  for (const change of [
    { max_concurrent_streams: 63 },
    { max_concurrent_streams: 513 },
    { heartbeat_interval_s: 4 },
    { heartbeat_interval_s: 31 },
    { capabilities: times(17, (i) => `c${i}`) },
    { capabilities: [1] },
    { console_host: "Demo.hortus.me" },
    { instance_id: "demo.one" },
    { web_base_domain: "192.0.2.1" },
  ]) {
    violates(messages.authOk, { ...AUTH_OK, ...change })
  }
})

test("a relay limit that isn't an integer from 1 to 1,000,000 is replaced by its default", () => {
  const limits = (value: unknown) => parseBody(messages.authOk, { ...AUTH_OK, limits: value }).limits
  const defaults = {
    acme_requests_per_min: 600,
    edge_max_cache_object_mb: 10,
    edge_max_request_body_mb: 25,
    cache_purges_per_min: 60,
    custom_domain_verifies_per_min: 12,
  }
  for (const value of [undefined, null, "none", 5, [], {}]) expect(limits(value), JSON.stringify(value)).toEqual(defaults)
  expect(
    limits({
      acme_requests_per_min: 1,
      edge_max_cache_object_mb: 1_000_000,
      edge_max_request_body_mb: 0,
      cache_purges_per_min: 1_000_001,
      custom_domain_verifies_per_min: "12",
    }),
  ).toEqual({ ...defaults, acme_requests_per_min: 1, edge_max_cache_object_mb: 1_000_000 })
})

test("unknown codes in AUTH_ERROR and GOAWAY count as the code the protocol names for them", () => {
  expect(parseBody(messages.authError, { code: "new_reason", message: "a\nb", retry_after_s: 5 })).toEqual({
    code: "invalid_signature",
    message: null,
    retry_after_s: 5,
  })
  expect(parseBody(messages.goaway, { code: "superseded", by_conn_id: "c-1" })).toEqual({ code: "superseded", message: null, by_conn_id: "c-1" })
  for (const code of ["new_reason", "daemon_shutdown"]) expect(parseBody(messages.goaway, { code }).code).toBe("protocol_violation")
  violates(messages.goaway, {})
  violates(messages.drain, { reason: "rolling_deploy", grace_s: 0 })
  violates(messages.drain, { reason: "rolling_deploy", grace_s: 301 })
  expect(parseBody(messages.drain, { reason: "something_new", grace_s: 300 })).toEqual({ reason: "something_new", grace_s: 300 })
})

const ACK = { ...PLAN, revision: 3, console_accepted: true, ssh_accepted: false }

test("SYNC_ROUTES_ACK carries part of the policy, and reads codes the daemon doesn't know as the protocol says", () => {
  const domain = { ...SITE, custom_domain: "mybrand.net" }
  const ack = parseBody(messages.syncRoutesAck, {
    ...ACK,
    accepted: ["site_1"],
    rejected: [
      { site_id: "site_2", subdomain: "two", reason: "blocked_sni" },
      { site_id: "site_3", subdomain: "three", reason: "new_rule" },
    ],
    custom_domains: [
      { ...domain, status: "pending_dns", reason: "dns_txt_missing" },
      { ...domain, status: "active", www_status: "new_status", reason: "new_error", www_error: "dns_mixed_ips" },
      { ...domain, status: "new_status" },
    ],
  })
  expect(ack).toEqual({
    revision: 3,
    console_accepted: true,
    ssh_accepted: false,
    accepted: ["site_1"],
    rejected: [
      { site_id: "site_2", subdomain: "two", reason: "blocked_sni" },
      { site_id: "site_3", subdomain: "three", reason: "invalid_host" },
    ],
    custom_domains: [
      { ...domain, status: "pending_dns", www_status: "disabled", error: "dns_txt_missing", www_error: null },
      { ...domain, status: "active", www_status: "unknown", error: null, www_error: "dns_mixed_ips" },
    ],
    policy: { ...PLAN, custom_domains_allowed: false, max_custom_domains: 0 },
  })
  expect(parseBody(messages.syncRoutesAck, { ...ACK, accepted: null })).toMatchObject({ accepted: [], rejected: [], custom_domains: [] })
  for (const change of [{ revision: undefined }, { console_accepted: null }, { accepted: ["a b"] }, { rejected: [{ site_id: "a" }] }]) {
    violates(messages.syncRoutesAck, { ...ACK, ...change })
  }
})

test("EDGE_TLS_STATUS with a kind, status or member that breaks the rules is refused, except for an invalid certificate hash", () => {
  const site = { hostname_kind: "subdomain", ...SITE, hostname: "blog.demo.hortus.app", status: "active", checked_at: CHECKED }
  const domain = { ...site, hostname_kind: "custom_domain", hostname: "mybrand.net" }
  expect(parseBody(messages.edgeTlsStatus, { ...site, cert_sha256: "AB", cert_not_after: CHECKED, message: "x".repeat(300) })).toEqual({
    ...site,
    error: null,
    message: null,
    cert_sha256: null,
    cert_not_after: CHECKED,
  })
  expect(parseBody(messages.edgeTlsStatus, { ...domain, status: "error", error: "domain_reclaimed" })).toMatchObject({
    status: "error",
    error: "domain_reclaimed",
    www_status: "disabled",
    observed: null,
    observed_www: null,
  })
  violates(messages.edgeTlsStatus, { ...site, status: "error" })
  violates(messages.edgeTlsStatus, { ...site, hostname_kind: "apex" })
  violates(messages.edgeTlsStatus, { ...domain, status: "new_status" })
  violates(messages.edgeTlsStatus, { ...domain, checked_at: "now" })
})

test("what DNS returned for a custom domain has at most 16 addresses in each list", () => {
  const status = { hostname_kind: "custom_domain", ...SITE, hostname: "mybrand.net", status: "pending_dns", checked_at: CHECKED }
  const observed = { cname: "_x.edge.example", a: times(16, (i) => `8.8.8.${i}`), txt_matched: false, caa_warning: "a\u0000b" }
  expect(parseBody(messages.edgeTlsStatus, { ...status, observed, observed_www: { a: null } })).toMatchObject({
    observed: { ...observed, aaaa: [], unexpected_ips: [], caa_warning: null },
    observed_www: { cname: null, a: [], aaaa: [], unexpected_ips: [], caa_warning: null },
  })
  violates(messages.edgeTlsStatus, { ...status, observed: { ...observed, a: times(17, (i) => `8.8.8.${i}`) } })
  violates(messages.edgeTlsStatus, { ...status, observed: { ...observed, txt_matched: undefined } })
})

test("replies keep the relay's own error code, also one the daemon doesn't know, so that a retry can tell them apart", () => {
  const { replies } = messages
  expect(parseBody(replies.CACHE_PURGE.schema, { req_id: "r", ok: true, purged_generation: 4 })).toEqual({ ok: true, purged_generation: 4 })
  expect(parseBody(replies.CACHE_PURGE.schema, { req_id: "r", ok: false, error: "new_error" })).toEqual({ ok: false, error: "new_error", message: null })
  expect(parseBody(replies.CUSTOM_DOMAIN_VERIFY.schema, { ok: false, rpc_error: "rate_limited", message: "Wait." })).toEqual({
    ok: false,
    error: "rate_limited",
    message: "Wait.",
  })
  expect(
    parseBody(replies.ACME_DNS01_SET.schema, { ok: true, fqdn: "_acme-challenge.demo.hortus.app", propagated_hint_ms: 2000, expires_in_s: 300 }),
  ).toMatchObject({ propagated_hint_ms: 2000 })
  violates(replies.ACME_DNS01_CLEAR.schema, { req_id: "r" })
  violates(replies.ACME_DNS01_CLEAR.schema, { ok: false })
  violates(replies.CACHE_PURGE.schema, { ok: true })
  violates(replies.CUSTOM_DOMAIN_VERIFY.schema, { ok: true, ...SITE, custom_domain: "mybrand.net", status: "active", checked_at: CHECKED })
})

test("the largest SYNC_ROUTES, 256 sites of which 48 have a custom domain, has the size the protocol gives and fits in one frame", () => {
  const routes: messages.SyncRoutes = {
    revision: MAX,
    console: { host: hostOf(253), ssh_enabled: false },
    web_sites: times(256, (i) => ({
      site_id: "s".repeat(36),
      subdomain: "a".repeat(63),
      visibility: "public",
      cache_mode: "respect_origin",
      ...(i < 48 ? { custom_domain: hostOf(253), www_redirect: true } : {}),
    })),
  }
  const json = encodeControl({ type: "SYNC_ROUTES", body: routes }).length - 5
  expect(json).toBe(60_690)
  expect(json).toBeLessThanOrEqual(65_000)
})

test("the largest AUTH_OK, PLAN_UPDATE and SYNC_ROUTES_ACK a relay may send are read in full", () => {
  const size = (body: object) => Buffer.byteLength(JSON.stringify(body))
  const url = `https://${"a".repeat(2040)}`
  const domains = times(48, () => hostOf(253))
  const policy = {
    plan: "p".repeat(32),
    max_web_sites: MAX,
    allow_public_sites: false,
    custom_domains_allowed: false,
    max_custom_domains: MAX,
    grace_until: "2026-12-17T10:00:00.123456789Z",
    upgrade_url: url,
    blocked_sni: times(256, () => ({ subdomain: "a".repeat(63), reason: "r".repeat(64) })),
    blocked_domains: domains.map((domain) => ({ domain, reason: "r".repeat(64) })),
    edge_dns_targets: {
      cname_target: hostOf(253),
      ipv4: times(8, () => "203.100.113.100"),
      ipv6: times(8, () => "2a01:1db8:1111:1111:1111:1111:1111:1111"),
      acme_account_uri: url,
      caa_identities: domains.slice(0, 4),
    },
  }
  const unusedAddressBytes = 8 * (45 - 39)
  expect(size(policy)).toBe(62_671 - unusedAddressBytes)
  expect(parsePolicy(policy, false)).toEqual({ ...policy, plan: "paid" })

  const authOk = {
    instance_id: "a".repeat(63),
    console_host: hostOf(253),
    web_base_domain: hostOf(253),
    capabilities: times(16, () => "c".repeat(32)),
    max_concurrent_streams: 512,
    heartbeat_interval_s: 30,
    limits: Object.fromEntries(Object.keys(parseBody(messages.authOk, AUTH_OK).limits).map((name) => [name, MAX])),
  }
  expect(size({ ...authOk, ...policy })).toBe(64_158 - unusedAddressBytes)
  expect(parseBody(messages.authOk, { ...authOk, ...policy }).console_host).toBe(hostOf(253))

  const ack = {
    ...ACK,
    revision: MAX,
    plan: "p".repeat(32),
    max_web_sites: MAX,
    allow_public_sites: false,
    custom_domains_allowed: false,
    max_custom_domains: MAX,
    console_accepted: false,
    accepted: times(48, () => "s".repeat(36)),
    rejected: times(208, () => ({ site_id: "s".repeat(36), subdomain: "a".repeat(63), reason: "r".repeat(32) })),
    custom_domains: domains.map((custom_domain) => ({
      site_id: "s".repeat(36),
      custom_domain,
      status: "s".repeat(32),
      www_status: "s".repeat(32),
      reason: "r".repeat(32),
      www_error: "r".repeat(32),
    })),
  }
  expect(size(ack)).toBe(62_435)
  expect(parseBody(messages.syncRoutesAck, ack).rejected).toHaveLength(208)
})
