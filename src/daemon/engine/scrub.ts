import type { Ctx } from "../context.ts"
import { credentialEnv, mcpHeaders, type StorageState } from "../core/resources.ts"
import { openJson } from "../crypto.ts"
import { json } from "../db/index.ts"
import type { CredentialRow, McpServerRow } from "../db/rows.ts"
import type { Scrubber } from "../runtime.ts"

const MIN_SECRET = 8
const MIN_STORAGE_VALUE = 16
const MIN_HTTP_ONLY_COOKIE = 12
const MIN_ENTROPY_BITS = 3.5

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

function encodings(value: string): string[] {
  const bytes = Buffer.from(value)
  const quoted = JSON.stringify(value).slice(1, -1)
  const ascii = quoted.replace(/[\u0080-\uffff]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`)
  return [value, bytes.toString("base64"), bytes.toString("base64").replace(/=+$/, ""), bytes.toString("base64url"), encodeURIComponent(value), quoted, ascii]
}

function overlap(left: string, right: string, max: number): number {
  for (let k = Math.min(left.length, right.length, max); k > 0; k--) {
    let i = 0
    while (i < k && left.charCodeAt(left.length - k + i) === right.charCodeAt(i)) i++
    if (i === k) return k
  }
  return 0
}

function safeEnd(text: string, needles: string[]): number {
  let end = text.length
  for (const needle of needles) end = Math.min(end, text.length - overlap(text, needle, needle.length - 1))
  for (;;) {
    let next = end
    for (const needle of needles) {
      const at = text.indexOf(needle, Math.max(0, end - needle.length + 1))
      if (at !== -1 && at < next) next = at
    }
    if (next === end) return end
    end = next
  }
}

const reversed = (text: string) => text.split("").reverse().join("")

export function createScrubber(): Scrubber {
  const labels = new Map<string, string>()
  let pattern: RegExp | null = null
  let longest = 0

  const scrubText = (text: string) => {
    if (!labels.size) return text
    pattern ??= new RegExp(
      [...labels.keys()]
        .sort((a, b) => b.length - a.length)
        .map(escapeRegExp)
        .join("|"),
      "g",
    )
    return text.replace(pattern, (match) => `[REDACTED:${labels.get(match)}]`)
  }
  const scrub = (value: unknown): unknown => {
    if (typeof value === "string") return scrubText(value)
    if (Array.isArray(value)) return value.map(scrub)
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, scrub(item)]))
    return value
  }
  return {
    add(label, values) {
      for (const value of values) {
        for (const needle of encodings(value)) {
          if (labels.has(needle)) continue
          labels.set(needle, label)
          longest = Math.max(longest, needle.length)
          pattern = null
        }
      }
    },
    scrub: scrub as Scrubber["scrub"],
    longest: () => longest,
    trimCut(head, tail) {
      const needles = [...labels.keys()]
      const kept = safeEnd(reversed(tail), needles.map(reversed))
      return [head.slice(0, safeEnd(head, needles)), tail.slice(tail.length - kept)]
    },
  }
}

export function scrubberOf(ctx: Ctx, sessionId: string): Scrubber {
  let scrubber = ctx.runtime.scrubbers.get(sessionId)
  if (!scrubber) ctx.runtime.scrubbers.set(sessionId, (scrubber = createScrubber()))
  return scrubber
}

export const envSecrets = (env: { value: string; secret: boolean }[]) =>
  env.filter((entry) => entry.secret && entry.value.length >= MIN_SECRET).map((entry) => entry.value)

export const withEachLine = (secrets: string[]) =>
  secrets.flatMap((secret) => [
    secret,
    ...secret
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length >= MIN_SECRET),
  ])

export function headerSecrets(headers: { value: string; secret: boolean }[]): string[] {
  return headers.filter((header) => header.secret).flatMap((header) => [header.value, ...header.value.split(/\s+/)].filter((part) => part.length >= MIN_SECRET))
}

function entropyBits(text: string): number {
  const counts = new Map<string, number>()
  for (const char of text) counts.set(char, (counts.get(char) ?? 0) + 1)
  const length = [...text].length
  let bits = 0
  for (const count of counts.values()) bits -= (count / length) * Math.log2(count / length)
  return bits
}

const highEntropy = (value: string) => value.length >= MIN_STORAGE_VALUE && entropyBits(value) >= MIN_ENTROPY_BITS

export function storageSecrets(state: StorageState): string[] {
  const cookies = state.cookies
    .filter((cookie) => highEntropy(cookie.value) || (cookie.httpOnly && cookie.value.length >= MIN_HTTP_ONLY_COOKIE))
    .map((cookie) => cookie.value)
  const stored = state.origins.flatMap((origin) => origin.localStorage.map((item) => item.value).filter(highEntropy))
  return [...cookies, ...stored]
}

function secretLabels(ctx: Ctx, id: string): [string, string[]][] {
  const credential = ctx.db.get<CredentialRow>("SELECT * FROM credentials WHERE id = ?", id)
  if (credential?.kind === "env") return credentialEnv(ctx, credential).map((entry) => [entry.key, envSecrets([entry])])
  if (credential) return [[credential.name, storageSecrets(openJson<StorageState>(ctx.key, credential.encrypted_blob))]]
  const server = ctx.db.get<McpServerRow>("SELECT * FROM mcp_servers WHERE id = ?", id)
  return server ? [[server.name, headerSecrets(mcpHeaders(ctx, server))]] : []
}

export function scrubberFor(ctx: Ctx, ids: string[]): Scrubber {
  const scrubber = createScrubber()
  for (const id of new Set(ids)) for (const [label, values] of secretLabels(ctx, id)) scrubber.add(label, values)
  return scrubber
}

export function hideSecretsOf(ctx: Ctx, sessionId: string, ids: string[]): void {
  const scrubber = scrubberOf(ctx, sessionId)
  for (const id of ids) for (const [label, values] of secretLabels(ctx, id)) scrubber.add(label, values)
  const known = json<string[]>(ctx.db.get<{ scrub_sources: string }>("SELECT scrub_sources FROM sessions WHERE id = ?", sessionId)?.scrub_sources ?? "[]")
  const added = ids.filter((id) => !known.includes(id))
  if (added.length) ctx.db.tx(() => ctx.db.run("UPDATE sessions SET scrub_sources = ? WHERE id = ?", JSON.stringify([...known, ...added]), sessionId))
}

export function restoreScrubbers(ctx: Ctx): void {
  const sessions = ctx.db.all<{ id: string; scrub_sources: string }>(
    "SELECT id, scrub_sources FROM sessions WHERE scrub_sources != '[]' AND status NOT IN ('done', 'failed', 'aborted')",
  )
  for (const session of sessions) hideSecretsOf(ctx, session.id, json<string[]>(session.scrub_sources))
}
