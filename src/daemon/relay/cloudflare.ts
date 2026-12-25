import { z } from "zod"

import { asciiDomain, wwwAlias } from "../../shared/domains.ts"
import type { CloudflarePlan, CloudflareRecord, DomainRecords } from "../../shared/model.ts"
import type { Ctx } from "../context.ts"
import { dispatcherFor } from "../core/egress.ts"
import { sha256hex } from "../crypto.ts"
import { ApiError, conflict, invalid } from "../errors.ts"
import { canonical } from "../net/firewall.ts"
import { readCapped, safeFetch } from "../net/http.ts"

const API = "https://api.cloudflare.com/client/v4"
const READ_MS = 20_000
const WRITE_MS = 30_000
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024
const PER_PAGE = 100
const MAX_PAGES = 20
const MAX_ERROR = 300
const TRAFFIC_TYPES = ["A", "AAAA", "CNAME", "HTTPS"]
const PROOF_START = "hortus-verify="

export type Wanted = { domain: string; www: boolean; dns: DomainRecords; isAppsDomain: boolean }
type StoredRecord = CloudflareRecord & { id: string }
type Zone = { id: string; name: string }
export type ZonePlan = { zone: Zone; plan: CloudflarePlan; removeIds: string[] }

const envelope = z.object({
  success: z.boolean(),
  errors: z.array(z.object({ code: z.number(), message: z.string() })).nullish(),
  result: z.unknown().optional(),
  result_info: z.object({ total_pages: z.number().nullish() }).nullish(),
})
type Envelope = z.infer<typeof envelope>
const zones = z.array(z.object({ id: z.string().regex(/^\w+$/), name: z.string(), status: z.string(), type: z.string().default("full") }))
const records = z.array(z.object({ id: z.string(), type: z.string(), name: z.string(), content: z.string().default(""), proxied: z.boolean().nullish() }))

const unreachable = (why: string) => new ApiError(502, "cloudflare_unreachable", `hortus couldn't read from Cloudflare: ${why} Try again in a moment.`)
const unexpected = () => unreachable("it sent an answer that hortus doesn't understand.")
const outcomeUnknown = () =>
  new ApiError(504, "cloudflare_outcome_unknown", "Cloudflare didn't confirm the changes, so they may or may not have been saved. Check the current records.")

function refusal(token: string, { errors }: Envelope): ApiError {
  const { code, message } = errors?.[0] ?? { code: null, message: "no reason given" }
  const text = message
    .replaceAll(token, "…")
    .replace(/[\p{C}\s]+/gu, " ")
    .slice(0, MAX_ERROR)
  return new ApiError(
    502,
    "cloudflare_error",
    `Cloudflare says: ${text}${code === null ? "" : ` (code ${code})`}. Check that the token is complete, hasn't expired, and has Zone: Read and DNS: Edit.`,
  )
}

async function send(ctx: Ctx, token: string, path: string, signal: AbortSignal, body?: unknown): Promise<{ status: number; answer: Envelope | null }> {
  const response = await safeFetch(`${API}${path}`, {
    dispatcher: dispatcherFor(ctx, { allow: "global" }),
    method: body ? "POST" : "GET",
    headers: { authorization: `Bearer ${token}`, accept: "application/json", "user-agent": "hortus", ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal,
    redirects: { max: 0 },
    httpsOnly: true,
  })
  const text = (await readCapped(response, MAX_RESPONSE_BYTES)).data.toString("utf8")
  try {
    return { status: response.status, answer: envelope.parse(JSON.parse(text)) }
  } catch {
    return { status: response.status, answer: null }
  }
}

async function read<T>(ctx: Ctx, token: string, path: string, query: Record<string, string>, result: z.ZodType<T[]>, signal: AbortSignal): Promise<T[]> {
  const found: T[] = []
  for (let page = 1; page <= MAX_PAGES; page++) {
    const { answer } = await send(ctx, token, `${path}?${new URLSearchParams({ ...query, page: String(page) })}`, signal).catch((error: unknown) => {
      if (error instanceof ApiError) throw unreachable(error.message)
      throw unreachable("it didn't respond in time.")
    })
    if (!answer) throw unexpected()
    if (!answer.success) throw refusal(token, answer)
    const items = result.safeParse(answer.result)
    if (!items.success) throw unexpected()
    found.push(...items.data)
    if (page >= (answer.result_info?.total_pages ?? 1)) return found
  }
  throw unreachable("it has too many records for this name.")
}

async function findZone(ctx: Ctx, token: string, domain: string, signal: AbortSignal): Promise<Zone> {
  for (let name = domain; name.includes("."); name = name.slice(name.indexOf(".") + 1)) {
    const found = await read(ctx, token, "/zones", { name, per_page: "50" }, zones, signal)
    const usable = found.filter((zone) => asciiDomain(zone.name) === name && zone.status === "active" && zone.type === "full")
    if (usable.length === 1) return { id: usable[0]!.id, name }
  }
  throw new ApiError(
    409,
    "cloudflare_no_zone",
    `This token can't see an active Cloudflare zone for ${domain}. Create a token that includes the domain, or add the records yourself.`,
  )
}

const unquoted = (content: string) =>
  content.startsWith('"') ? [...content.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map(([, part]) => part!.replace(/\\(.)/g, "$1")).join("") : content

function normalContent(type: string, content: string): string {
  if (type === "TXT") return unquoted(content)
  if (type === "CNAME") return asciiDomain(content) ?? content
  if (type === "A" || type === "AAAA") return canonical(content)?.toString() ?? content
  return content
}

async function readRecords(ctx: Ctx, token: string, zone: Zone, name: string, signal: AbortSignal): Promise<StoredRecord[]> {
  const found = await read(ctx, token, `/zones/${zone.id}/dns_records`, { "name.exact": name, per_page: String(PER_PAGE) }, records, signal)
  return found
    .filter((record) => asciiDomain(record.name) === name)
    .map(({ id, type, content, proxied }) => ({ id, type, name, content: normalContent(type, content), proxied: !!proxied }))
    .sort((a, b) => (a.id < b.id ? -1 : 1))
}

const isSame = (a: CloudflareRecord, b: CloudflareRecord) => a.type === b.type && a.name === b.name && a.content === b.content && a.proxied === b.proxied
const visible = ({ type, name, content, proxied }: CloudflareRecord): CloudflareRecord => ({ type, name, content, proxied })

const trafficNames = ({ domain, www }: Wanted) => (www ? [domain, wwwAlias(domain)] : [domain])

function desiredRecords(zone: Zone, current: StoredRecord[], wanted: Wanted): CloudflareRecord[] {
  const { domain, dns, isAppsDomain } = wanted
  const record = (type: string, name: string, content: string) => ({ type, name, content: normalContent(type, content), proxied: false })
  const traffic = trafficNames(wanted).flatMap((name) => {
    const isBelowApex = name !== zone.name
    const hasOthers = isBelowApex && current.some((one) => one.name === name && !TRAFFIC_TYPES.includes(one.type))
    const target = name === domain ? dns.cnameTarget : domain
    if (target && !hasOthers && !(isBelowApex && isAppsDomain)) return [record("CNAME", name, target)]
    const addresses = [...dns.ipv4.map((ip) => record("A", name, ip)), ...dns.ipv6.map((ip) => record("AAAA", name, ip))]
    if (addresses.length) return addresses
    const why = hasOthers
      ? `${name} has other records, such as email records, so it needs the Relay's IP addresses, and the Relay hasn't provided any.`
      : target
        ? `${name} needs the Relay's IP addresses, because a CNAME record there can stop the other apps from getting certificates, and the Relay hasn't provided any.`
        : `The Relay hasn't provided an address that ${name} can point to.`
    throw new ApiError(409, "cloudflare_no_target", `${why} Ask a System Admin to contact the Relay's operator.`)
  })
  return [record("TXT", dns.txt.name, dns.txt.value), ...traffic]
}

export function planFor(zone: Zone, current: StoredRecord[], wanted: Wanted): ZonePlan {
  const desired = desiredRecords(zone, current, wanted)
  const names = trafficNames(wanted)
  const isReplaceable = ({ type, name, content }: CloudflareRecord) =>
    name === wanted.dns.txt.name
      ? type === "CNAME" || (type === "TXT" && content.startsWith(PROOF_START))
      : names.includes(name) && TRAFFIC_TYPES.includes(type)
  const keep = current.filter((one) => desired.some((other) => isSame(one, other)))
  const remove = current.filter((one) => isReplaceable(one) && !keep.includes(one))
  const create = desired.filter((one) => !keep.some((other) => isSame(one, other)))
  const hash = sha256hex(JSON.stringify([zone.id, keep, remove, create]))
  return {
    zone,
    plan: { zoneName: zone.name, keep: keep.map(visible), remove: remove.map(visible), create, hash },
    removeIds: remove.map(({ id }) => id),
  }
}

export function checkedToken(typed: string): string {
  const token = typed.trim()
  if (/^([0-9a-f]{37}$|cfk_)/i.test(token)) {
    throw new ApiError(400, "cloudflare_global_key", "This looks like a Global API Key, which hortus can't use. Create an API token instead.")
  }
  if (!/^[\w.~+/=-]+$/.test(token)) throw invalid("This isn't a Cloudflare API token. Copy the whole token from Cloudflare and paste it again.")
  return token
}

export async function readPlan(ctx: Ctx, token: string, wanted: Wanted): Promise<ZonePlan> {
  const signal = AbortSignal.timeout(READ_MS)
  const zone = await findZone(ctx, token, wanted.domain, signal)
  const names = [wanted.dns.txt.name, ...trafficNames(wanted)]
  const current = await Promise.all(names.map((name) => readRecords(ctx, token, zone, name, signal)))
  return planFor(zone, current.flat(), wanted)
}

export async function writePlan(ctx: Ctx, token: string, { zone, plan, removeIds }: ZonePlan): Promise<void> {
  const posts = plan.create.map(({ type, name, content, proxied }) => ({ type, name, content: type === "TXT" ? `"${content}"` : content, proxied, ttl: 1 }))
  const body = { deletes: removeIds.map((id) => ({ id })), posts }
  const { status, answer } = await send(ctx, token, `/zones/${zone.id}/dns_records/batch`, AbortSignal.timeout(WRITE_MS), body).catch((error: unknown) => {
    if (error instanceof ApiError && error.code === "egress_blocked") throw conflict(error.message)
    throw outcomeUnknown()
  })
  if (!answer || status >= 500) throw outcomeUnknown()
  if (!answer.success) throw refusal(token, answer)
}
