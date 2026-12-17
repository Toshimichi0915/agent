export type ExecMethods = {
  read: {
    params: { path: string; offset?: number; limit?: number; cwd?: string }
    result: { content: string; totalLines: number; uploads: string[]; shownEnd?: number; lineTruncated?: boolean; target?: string }
  }
  ls: {
    params: { path?: string; cwd?: string }
    result: { entries: { name: string; type: "file" | "dir" | "symlink" | "other"; size: number }[]; truncated: boolean; uploads: string[]; target?: string }
  }
  glob: { params: { pattern: string; path?: string; cwd?: string }; result: { paths: string[]; truncated: boolean; uploads: string[]; target?: string } }
  grep: {
    params: { pattern: string; path?: string; glob?: string; ignoreCase?: boolean; maxResults?: number; cwd?: string }
    result: { matches: { path: string; line: number; text: string; at: number }[]; truncated: boolean; uploads: string[]; target?: string }
  }
  write: { params: { path: string; content: string; cwd?: string }; result: { bytes: number; target?: string } }
  edit: { params: { path: string; oldText: string; newText: string; replaceAll?: boolean; cwd?: string }; result: { replacements: number; target?: string } }
  bash: {
    params: { command: string; timeoutMs?: number; cwd?: string }
    result: {
      exitCode: number | null
      signal: string | null
      timedOut: boolean
      output: string
      omittedBytes: number
      spillPath?: string
      totalBytes?: number
      spillTruncated?: boolean
    }
  }
  secrets: { params: GuestSecrets; result: { credentials: number } }
  browser: { params: BrowserAction; result: { text: string; url: string; png?: string; omittedBytes?: number; page?: PageSnapshot } }
  git_inspect: { params: { repo: string; kind: "status" | "diff" }; result: { output: string; exitCode: number | null; truncated: boolean } }
  login_start: { params: { url?: string }; result: { ok: true } }
  vnc_connect: { params: { marker: string }; result: { ok: true } }
  storage_state: { params: Record<string, never>; result: { cookies: unknown[]; origins: unknown[] } }
  web_sites: { params: { sites: GuestSite[] }; result: { sites: Record<string, SiteStatus> } }
  web_restart: { params: { id: string; waitMs: number }; result: SiteStatus }
  web_shutdown: { params: Record<string, never>; result: { ok: true } }
  check_secrets: { params: { id: string; env: { key: string; value: string }[]; storage: unknown[] }; result: { ok: true } }
  check_forget: { params: { id: string }; result: { ok: true } }
  run_check: {
    params: { runId: string; secretsId: string | null; command: string; cwd: string; timeoutMs: number }
    result: { exitCode: number | null; signal: string | null; timedOut: boolean; head: string; tail: string; omittedBytes: number }
  }
  sync: { params: Record<string, never>; result: { ok: true } }
  registries: { params: RegistryConfigs; result: { ok: true } }
  service_pull: {
    params: { id: string; image: string; digest: string | null; always: boolean; cached: boolean; auth: string | null; timeoutMs: number }
    result: { digest: string; image: string }
  }
  service_run: { params: GuestService; result: ContainerStatus }
  service_stop: { params: { id: string }; result: { ok: true } }
  service_shutdown: { params: { maxGraceS: number }; result: { ok: true } }
  volumes_delete: { params: { ids: string[] }; result: { ok: true } }
  images_prune: { params: { keep: string[] }; result: { bytes: number } }
}

export type RegistryConfigs = { cached: string; direct: string }

export type GuestService = {
  id: string
  name: string
  image: string
  ports: number[]
  entrypoint: string[] | null
  command: string[] | null
  env: Record<string, string>
  mounts: { volumeId: string; path: string; readOnly: boolean }[]
  healthcheck: string | null
  memoryMb: number
  graceS: number
}
export type ContainerStatus = { state: "starting" | "running" | "crash_loop"; exitCode: number | null }

export type GuestSite = { id: string; port: number; command: string; cwd: string; env: Record<string, string> }
export type SiteStatus = { state: "starting" | "running" | "crash_loop" | "exited"; exitCode: number | null; signal: string | null }
export type ExecEvent =
  | ({ event: "site"; id: string } & SiteStatus)
  | ({ event: "service"; id: string } & ContainerStatus)
  | { event: "volumes"; sizes: Record<string, number> }
  | { event: "log"; id: string; stream: "out" | "err"; text: string }

export type GuestSecrets = { env: Record<string, { key: string; value: string }[]>; storage: Record<string, unknown> }

export type BrowserAction =
  | { action: "navigate"; url: string }
  | { action: "click"; selector: string }
  | { action: "type"; selector: string; text: string; submit?: boolean }
  | { action: "eval"; expression: string }
  | { action: "snapshot" }
  | { action: "screenshot"; fullPage?: boolean }

export type ExecMethod = keyof ExecMethods

export type ExecRequest = { id: number; method: ExecMethod | "cancel"; params: unknown }
export type ExecResponse = { id: number; result?: unknown; error?: { message: string } }
export type ExecReady = { event: "ready"; kind: string; protocol: number }

export const EXEC_PROTOCOL = 7

export type PageSnapshot = { title: string; text: string; omittedBytes: number; elements: { selector: string; kind: string; label: string; value: string }[] }

export const TOOL_RESULT_CAP = 64 * 1024
export const PAGE_BYTES = 20 * 1024
export const DEFAULT_PAGE_LINES = 400
export const BASH_INLINE_HEAD = 4 * 1024
export const BASH_INLINE_TAIL = 16 * 1024
const BINARY_SNIFF_BYTES = 8192

export const looksBinary = (data: Buffer) => data.subarray(0, BINARY_SNIFF_BYTES).includes(0)

export const TOO_MUCH_SITE_DATA = "This browser holds too much site data to save. Close it, open a new one and visit only the site you are signing in to."

export function trimUtf8End(buf: Buffer): Buffer {
  let i = buf.length
  let cont = 0
  while (i > 0 && cont < 4 && (buf[i - 1]! & 0xc0) === 0x80) {
    i--
    cont++
  }
  if (i === 0) return buf.subarray(0, 0)
  const lead = buf[i - 1]!
  const need = lead < 0x80 ? 1 : (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 1
  return cont + 1 < need ? buf.subarray(0, i - 1) : buf
}

export const SYNC_TIMEOUT_MS = 3000
export const CHECK_OUTPUT_HEAD = 4 * 1024
export const CHECK_OUTPUT_TAIL = 12 * 1024

export function trimUtf8Start(buf: Buffer): Buffer {
  let start = 0
  while (start < buf.length && start < 4 && (buf[start]! & 0xc0) === 0x80) start++
  return buf.subarray(start)
}

export function keepEnds(text: string, cap: number): { text: string; omittedBytes: number } {
  const bytes = Buffer.from(text)
  if (bytes.length <= cap) return { text, omittedBytes: 0 }
  return { text: bytes.subarray(0, cap / 2).toString() + bytes.subarray(bytes.length - cap / 2).toString(), omittedBytes: bytes.length - cap }
}

export function capSplit(text: string, headCap: number, tailCap: number, omittedBytes = 0): string {
  const bytes = Buffer.from(text)
  const totalCap = headCap + tailCap
  if (bytes.length <= totalCap && omittedBytes === 0) return text
  const takeHead = bytes.length <= totalCap ? Math.floor(bytes.length / 2) : Math.min(headCap, bytes.length)
  const takeTail = bytes.length <= totalCap ? bytes.length - takeHead : Math.min(tailCap, bytes.length - takeHead)
  const head = trimUtf8End(bytes.subarray(0, takeHead)).toString("utf8")
  const tail = trimUtf8Start(bytes.subarray(bytes.length - takeTail)).toString("utf8")
  const dropped = bytes.length - Buffer.byteLength(head) - Buffer.byteLength(tail) + omittedBytes
  if (dropped <= 0) return text
  return `${head}\n...[truncated ${dropped} bytes]...\n${tail}`
}

export function capText(text: string, omittedBytes = 0, cap = TOOL_RESULT_CAP): string {
  const half = Math.floor(cap / 2)
  return capSplit(text, half, cap - half, omittedBytes)
}

export type PageOptions = { start?: number; end?: number; limit?: number; maxBytes?: number; maxLines?: number; truncateLongLine?: boolean }
export type PageResult = { content: string; totalLines: number; shownStart: number; shownEnd: number; truncated: boolean; lineTruncated: boolean }

export function truncateLine(line: string, maxBytes = PAGE_BYTES): { line: string; truncated: boolean } {
  const bytes = Buffer.from(line)
  if (bytes.length <= maxBytes) return { line, truncated: false }
  const budget = Math.max(64, maxBytes - 64)
  const cut = trimUtf8End(bytes.subarray(0, budget)).toString("utf8")
  const omitted = bytes.length - Buffer.byteLength(cut)
  return { line: `${cut} ... [line truncated: ${omitted} bytes omitted]`, truncated: true }
}

export function pageLines(text: string, opts: PageOptions = {}): PageResult {
  const lines = text.split("\n")
  if (lines.at(-1) === "") lines.pop()
  const totalLines = lines.length
  const start = Math.max(1, Math.trunc(opts.start ?? 1))
  const maxLines = opts.maxLines ?? 10_000
  const maxBytes = opts.maxBytes ?? PAGE_BYTES
  const byLimit = start - 1 + Math.min(maxLines, Math.max(1, Math.trunc(opts.limit ?? DEFAULT_PAGE_LINES)))
  const last =
    opts.end !== undefined
      ? Math.min(totalLines, Math.trunc(opts.end), opts.limit !== undefined ? byLimit : start - 1 + maxLines)
      : Math.min(totalLines, byLimit)
  if (totalLines === 0 || start > totalLines || last < start) {
    return { content: "", totalLines, shownStart: start, shownEnd: Math.min(start - 1, Math.max(0, last)), truncated: false, lineTruncated: false }
  }
  const out: string[] = []
  let used = 0
  let lineTruncated = false
  for (let n = start; n <= last; n++) {
    const prefix = `${String(n).padStart(6)}\t`
    const raw = lines[n - 1]!
    const row = prefix + raw
    const add = Buffer.byteLength(row) + (out.length ? 1 : 0)
    if (out.length > 0 && used + add > maxBytes) break
    if (out.length === 0 && add > maxBytes) {
      if (opts.truncateLongLine === false) {
        out.push(row)
        break
      }
      const cut = truncateLine(row, maxBytes)
      out.push(cut.line)
      lineTruncated = cut.truncated
      break
    }
    out.push(row)
    used += add
  }
  const shownEnd = start + out.length - 1
  return { content: out.join("\n"), totalLines, shownStart: start, shownEnd, truncated: shownEnd < totalLines || lineTruncated, lineTruncated }
}

const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff
const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff

export function excerptLine(line: string, at: number, maxChars = 500): string {
  if (line.length <= maxChars) return line
  let start = Math.max(0, Math.min(at - Math.floor(maxChars / 5), line.length - maxChars))
  let end = start + maxChars
  if (start > 0 && isLowSurrogate(line.charCodeAt(start))) start++
  if (end < line.length && isHighSurrogate(line.charCodeAt(end - 1))) end--
  return `${start > 0 ? "…" : ""}${line.slice(start, end)}${end < line.length ? "…" : ""}`
}

const MAX_PRETTY_JSON_DEPTH = 64
const MAX_PRETTY_JSON_OUT = 2 * 1024 * 1024

function fitsPrettyJson(body: string): boolean {
  let depth = 0
  let est = body.length
  let inString = false
  let escaped = false
  for (let i = 0; i < body.length; i++) {
    const ch = body.charCodeAt(i)
    if (inString) {
      if (escaped) escaped = false
      else if (ch === 92) escaped = true
      else if (ch === 34) inString = false
      continue
    }
    if (ch === 34) {
      inString = true
    } else if (ch === 123 || ch === 91) {
      depth++
      if (depth > MAX_PRETTY_JSON_DEPTH) return false
      est += 1 + depth * 2
    } else if (ch === 125 || ch === 93) {
      if (depth > 0) depth--
      est += 1 + depth * 2
    } else if (ch === 44) {
      est += 1 + depth * 2
    } else if (ch === 58) {
      est += 1
    }
    if (est > MAX_PRETTY_JSON_OUT) return false
  }
  return true
}

export function prettyJson(body: string, contentType = ""): string {
  const text = body.replace(/^\uFEFF/, "")
  if (text.length > 1024 * 1024) return body
  const isJsonType = /(?:^|\/|\+)json\b/i.test(contentType)
  const trimmed = text.trimStart()
  if (!isJsonType && !trimmed.startsWith("{") && !trimmed.startsWith("[")) return body
  const lines = text.split("\n")
  if (lines.at(-1) === "") lines.pop()
  if (lines.length > 1 && text.length / lines.length <= 400) return body
  if (!fitsPrettyJson(text)) return body
  try {
    const formatted = JSON.stringify(JSON.parse(text), null, 2)
    return formatted.length <= MAX_PRETTY_JSON_OUT ? formatted : body
  } catch {
    return body
  }
}
