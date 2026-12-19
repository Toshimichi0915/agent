import { isIP, isIPv4 } from "node:net"
import ipaddr from "ipaddr.js"
import { z } from "zod"

import { isUnder, MAX_HOST_NAME } from "../../shared/domains.ts"

const MAX_TEXT_BYTES = 256
const MAX_INSTANCE_NAME = MAX_HOST_NAME - "_acme-challenge.".length

const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
const DNS_LABEL = "[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?"
const dotted = (label: string) => new RegExp(`^(?=.{1,${MAX_HOST_NAME}}$)(?:${label}\\.)*(?!\\d+$)${label}$`)
const NOT_IN_TEXT = /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\p{Bidi_Control}]/u

export const label = z.string().regex(new RegExp(`^${LABEL}$`))
export const hostName = z.string().regex(dotted(LABEL))
export const dnsName = z.string().regex(dotted(DNS_LABEL))
export const siteId = z.string().regex(/^[A-Za-z0-9_-]{1,36}$/)
export const id = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/)
export const version = z.string().regex(/^[A-Za-z0-9._+-]{1,64}$/)
export const token = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/)
export const code = z.string().regex(/^[a-z0-9][a-z0-9_]{0,31}$/)
export const integer = z.int().min(0)
export const timestamp = z.iso.datetime().regex(/T\d\d:\d\d:\d\d(\.\d{1,9})?Z$/)
export const url = z
  .string()
  .max(2048)
  .regex(/^https:\/\/(?![/?#])[\x21\x23-\x5b\x5d-\x7e]+$/i)
  .refine((value) => URL.canParse(value))
export const ipv4 = z.string().refine(isIPv4)
export const ipv6 = z
  .string()
  .regex(/^[0-9a-f:.]*$/)
  .refine((value) => (isIP(value) === 6 && ipaddr.IPv6.parse(value).toRFC5952String() === value) || (value.startsWith("::ffff:") && isIPv4(value.slice(7))))
export const ip = z.union([ipv4, ipv6])
export const text = z.string().refine((value) => Buffer.byteLength(value) <= MAX_TEXT_BYTES && !NOT_IN_TEXT.test(value))
export const base64url = (bytes: number) =>
  z
    .string()
    .refine((value) => {
      const decoded = Buffer.from(value, "base64url")
      return decoded.length === bytes && decoded.toString("base64url") === value
    })
    .transform((value) => Buffer.from(value, "base64url"))
export const hex = (bytes: number) => z.string().regex(new RegExp(`^[0-9a-f]{${bytes * 2}}$`))

export const optional = <T extends z.ZodType>(type: T) => type.nullish().transform((value) => value ?? null)
export const optionalText = optional(text).catch(null)
export const list = <T extends z.ZodType>(type: T, max = Infinity) =>
  z
    .array(type)
    .max(max)
    .nullish()
    .transform((value) => value ?? [])

export function cleanText(value: string, maxBytes = MAX_TEXT_BYTES): string {
  const clean = value.replace(new RegExp(NOT_IN_TEXT, "gu"), " ")
  return clean.slice(0, new TextEncoder().encodeInto(clean, new Uint8Array(maxBytes)).read)
}

export function secondsUntil(retryAfter: string | undefined | null): number | null {
  if (!retryAfter) return null
  if (/^\d{1,9}$/.test(retryAfter)) return Number(retryAfter)
  const seconds = Math.ceil((Date.parse(retryAfter) - Date.now()) / 1000)
  return seconds > 0 ? seconds : null
}

export const says = (message: string | null) => (message ? ` The relay says: ${message}` : "")

export function canonicalHost(host: string): string | null {
  const name = host
    .toLowerCase()
    .replace(/:\d{0,5}$/, "")
    .replace(/\.$/, "")
  return hostName.safeParse(name).success ? name : null
}

export function nameProblem(names: { relay: string; console: string; web: string | null }): string | null {
  const all = [
    { name: names.relay, from: "relay.endpoint" },
    { name: names.console, from: "console.base_url" },
    ...(names.web === null ? [] : [{ name: names.web, from: "web.base_domain" }]),
  ]
  for (const a of all) {
    for (const b of all) {
      if (a === b || (a.name !== b.name && !isUnder(a.name, b.name))) continue
      const clash = a.name === b.name ? `${a.from} and ${b.from} are both ${a.name}` : `${a.name} (${a.from}) is under ${b.name} (${b.from})`
      return `The relay, the Console and web apps need separate names, none of them under another, but ${clash}. Use names such as relay.example.net, hortus.example.net and apps.example.net.`
    }
  }
  const long = all.slice(1).find(({ name }) => name.length > MAX_INSTANCE_NAME)
  return long ? `The host name in ${long.from} can be at most ${MAX_INSTANCE_NAME} characters long with a relay. Choose a shorter one.` : null
}
