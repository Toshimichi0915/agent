import { z } from "zod"

import { DOMAIN_ERRORS, EDGE_STATUSES, RELAY_DOMAIN_STATUSES, SITE_REJECTIONS, WWW_STATUSES, type CacheMode, type WebVisibility } from "../../shared/model.ts"
import { isPublicIp } from "../net/firewall.ts"
import { ProtocolViolation } from "./frames.ts"
import {
  base64url,
  cleanText,
  code,
  dnsName,
  hex,
  hostName,
  id,
  integer,
  ip,
  ipv4,
  ipv6,
  label,
  list,
  optional,
  optionalText,
  siteId,
  timestamp,
  token,
  url,
} from "./grammar.ts"

export const PROTOCOL = "hrp/1"
export const CAPABILITIES = ["tls_alpn01", "dns01_wildcard", "l7_public_edge", "custom_domains"] as const
export type Capability = (typeof CAPABILITIES)[number]

export const mistakesIn = (error: z.ZodError): string => cleanText(z.prettifyError(error))

export function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body)
  if (!result.success) throw new ProtocolViolation(mistakesIn(result.error))
  return result.data
}

const codeFrom = <T extends string, F>(known: readonly T[], otherwise: F) => z.union([z.enum(known), code.transform(() => otherwise)])
const valid = <T>(schema: z.ZodType<T>, max: number) =>
  z
    .array(z.unknown())
    .catch([])
    .transform((entries) =>
      entries
        .flatMap((entry) => {
          const result = schema.safeParse(entry)
          return result.success ? [result.data] : []
        })
        .slice(0, max),
    )

const PLANS = ["free", "paid", "oss"] as const
const planMembers = {
  plan: z.custom((plan) => plan !== undefined && plan !== null).pipe(z.enum(PLANS).catch("paid")),
  max_web_sites: integer,
  allow_public_sites: z.boolean(),
  custom_domains_allowed: z
    .boolean()
    .nullish()
    .transform((allowed) => allowed ?? false),
  max_custom_domains: integer.nullish().transform((max) => max ?? 0),
}

const policySchema = (allowPrivate: boolean) => {
  const usable = (address: string) => allowPrivate || isPublicIp(address)
  return z.object({
    ...planMembers,
    grace_until: optional(timestamp).catch(null),
    upgrade_url: optional(url).catch(null),
    blocked_sni: valid(z.object({ subdomain: label, reason: token }), 256),
    blocked_domains: valid(z.object({ domain: hostName, reason: token }), 48),
    edge_dns_targets: z
      .object({
        cname_target: optional(hostName).catch(null),
        ipv4: valid(ipv4.refine(usable), 8),
        ipv6: valid(ipv6.refine(usable), 8),
        acme_account_uri: optional(url).catch(null),
        caa_identities: list(hostName, 4).catch([]),
      })
      .nullable()
      .catch(null),
  })
}
export type Policy = z.output<ReturnType<typeof policySchema>>
export const parsePolicy = (body: unknown, allowPrivate: boolean): Policy => parseBody(policySchema(allowPrivate), body)

export const parseInitialPolicy = (body: Record<string, unknown>, allowPrivate: boolean): Partial<Policy> =>
  Object.fromEntries(
    Object.entries(policySchema(allowPrivate).shape).flatMap(([member, schema]) => {
      const { success, data } = schema.safeParse(body[member])
      return success && body[member] != null ? [[member, data]] : []
    }),
  )

export const authChallenge = z.union([
  z.object({ protocol: z.literal(PROTOCOL), nonce: base64url(32), relay_id: id, server_time: integer }),
  z.object({ protocol: z.string().refine((protocol) => protocol !== PROTOCOL) }).transform(() => null),
])
export type Challenge = NonNullable<z.output<typeof authChallenge>>

const limit = (usual: number) => z.int().min(1).max(1_000_000).catch(usual)
const limits = z.object({
  acme_requests_per_min: limit(600),
  edge_max_cache_object_mb: limit(10),
  edge_max_request_body_mb: limit(25),
  cache_purges_per_min: limit(60),
  custom_domain_verifies_per_min: limit(12),
})
export type RelayLimits = z.output<typeof limits>

export const authOk = z.object({
  instance_id: label,
  console_host: hostName,
  web_base_domain: optional(hostName),
  capabilities: list(z.string(), 16).transform((theirs) => CAPABILITIES.filter((capability) => theirs.includes(capability))),
  max_concurrent_streams: z.int().min(64).max(512),
  heartbeat_interval_s: z.int().min(5).max(30),
  limits: limits.catch(() => limits.parse({})),
})
export type AuthOk = z.output<typeof authOk>

export const authError = z.object({
  code: codeFrom(["invalid_signature", "unknown_instance", "instance_suspended", "protocol_unsupported", "rate_limited"], "invalid_signature" as const),
  message: optionalText,
  retry_after_s: optional(integer),
})

const domainError = optional(codeFrom(DOMAIN_ERRORS, null))
const wwwStatus = codeFrom(WWW_STATUSES, "unknown" as const)
  .nullish()
  .transform((status) => status ?? "disabled")

const ackDomain = z
  .object({
    site_id: siteId,
    custom_domain: hostName,
    status: codeFrom(RELAY_DOMAIN_STATUSES, null),
    www_status: wwwStatus,
    reason: domainError,
    www_error: domainError,
  })
  .transform(({ status, reason, ...entry }) => (status ? [{ ...entry, status, error: reason }] : []))

export const syncRoutesAck = z
  .object({
    ...planMembers,
    revision: integer,
    console_accepted: z.boolean(),
    ssh_accepted: z.boolean(),
    accepted: list(siteId),
    rejected: list(z.object({ site_id: siteId, subdomain: label, reason: codeFrom(SITE_REJECTIONS, "invalid_host" as const) })),
    custom_domains: list(ackDomain).transform((entries) => entries.flat()),
  })
  .transform(({ plan, max_web_sites, allow_public_sites, custom_domains_allowed, max_custom_domains, ...ack }) => ({
    ...ack,
    policy: { plan, max_web_sites, allow_public_sites, custom_domains_allowed, max_custom_domains },
  }))
export type SyncRoutesAck = z.output<typeof syncRoutesAck>

const observedWww = z.object({
  cname: optional(dnsName),
  a: list(ip, 16),
  aaaa: list(ip, 16),
  unexpected_ips: list(ip, 16),
  caa_warning: optionalText,
})
const observed = observedWww.extend({ txt_matched: z.boolean() })
export type Observed = z.output<typeof observed>
export type ObservedWww = z.output<typeof observedWww>

const certificate = { cert_not_after: optional(timestamp), cert_sha256: optional(hex(32)).catch(null) }
const customDomain = {
  site_id: siteId,
  status: z.enum(RELAY_DOMAIN_STATUSES),
  www_status: wwwStatus,
  error: domainError,
  www_error: domainError,
  message: optionalText,
  observed_www: optional(observedWww),
  ...certificate,
  www_cert_not_after: optional(timestamp),
  checked_at: timestamp,
}

export const edgeTlsStatus = z.discriminatedUnion("hostname_kind", [
  z.object({
    hostname_kind: z.literal("subdomain"),
    site_id: siteId,
    hostname: hostName,
    status: z.enum(EDGE_STATUSES),
    error: domainError,
    message: optionalText,
    ...certificate,
    checked_at: timestamp,
  }),
  z.object({ hostname_kind: z.literal("custom_domain"), hostname: hostName, ...customDomain, observed: optional(observed) }),
])
export type EdgeTlsStatus = z.output<typeof edgeTlsStatus>

export const drain = z.object({ reason: token, grace_s: z.int().min(1).max(300) })
export const heartbeat = z.object({ ts: integer })
export const goaway = z.object({
  code: codeFrom(["instance_suspended", "instance_revoked", "superseded", "drained", "internal_error", "protocol_violation"], "protocol_violation" as const),
  message: optionalText,
  by_conn_id: optional(id),
})
export type Goaway = z.output<typeof goaway>

export const replyId = z.object({ req_id: id })
const failed = z.object({ ok: z.literal(false), error: code, message: optionalText })
const ok = z.literal(true)

export const replies = {
  ACME_DNS01_SET: {
    type: "ACME_DNS01_ACK",
    schema: z.discriminatedUnion("ok", [z.object({ ok, fqdn: dnsName, propagated_hint_ms: integer, expires_in_s: integer }), failed]),
  },
  ACME_DNS01_CLEAR: { type: "ACME_DNS01_CLEAR_ACK", schema: z.discriminatedUnion("ok", [z.object({ ok }), failed]) },
  CACHE_PURGE: { type: "CACHE_PURGE_ACK", schema: z.discriminatedUnion("ok", [z.object({ ok, purged_generation: integer }), failed]) },
  CUSTOM_DOMAIN_VERIFY: {
    type: "CUSTOM_DOMAIN_VERIFY_ACK",
    schema: z.discriminatedUnion("ok", [
      z.object({ ok, custom_domain: hostName, ...customDomain, observed }),
      z.object({ ok: z.literal(false), rpc_error: code, message: optionalText }).transform(({ rpc_error, ...reply }) => ({ ...reply, error: rpc_error })),
    ]),
  },
} as const

type Dns01Record = { target: "web_base" | "console"; txt_value: string }
export type Requests = {
  ACME_DNS01_SET: Dns01Record & { ttl_s?: number }
  ACME_DNS01_CLEAR: Dns01Record
  CACHE_PURGE: { site_id: string } & ({ scope: "site" } | { scope: "prefix"; prefixes: string[] })
  CUSTOM_DOMAIN_VERIFY: { site_id: string; custom_domain: string }
}
export type RequestType = keyof Requests
export type Reply<T extends RequestType> = Extract<z.output<(typeof replies)[T]["schema"]>, { ok: true }>

export type SiteRoute = {
  site_id: string
  subdomain: string
  visibility: WebVisibility
  cache_mode?: Exclude<CacheMode, "static_assets">
  custom_domain?: string
  www_redirect?: true
}
export type SyncRoutes = { revision: number; console: { host: string; ssh_enabled: boolean }; web_sites: SiteRoute[] }
export type Hello = {
  protocol: typeof PROTOCOL
  instance_id: string
  daemon_version: string
  transport: "ws"
  pubkey: string
  signature: string
  conn_id: string
  replacing_conn_id: string | null
  capabilities: Capability[]
}
export type GoawayCode = "daemon_shutdown" | "instance_leaving" | "config_mismatch" | "drained" | "protocol_violation"
export type Sent = {
  HELLO: Hello
  SYNC_ROUTES: SyncRoutes
  HEARTBEAT: { ts: number }
  HEARTBEAT_ACK: { ts: number }
  GOAWAY: { code: GoawayCode; message?: string }
}
