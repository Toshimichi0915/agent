export type ExecMethods = {
  read: { params: { path: string; offset?: number; limit?: number }; result: { content: string; totalLines: number; uploads: string[] } }
  ls: { params: { path?: string }; result: { entries: { name: string; type: "file" | "dir" | "symlink" | "other"; size: number }[]; truncated: boolean; uploads: string[] } }
  glob: { params: { pattern: string; path?: string }; result: { paths: string[]; truncated: boolean; uploads: string[] } }
  grep: {
    params: { pattern: string; path?: string; glob?: string; ignoreCase?: boolean; maxResults?: number }
    result: { matches: { path: string; line: number; text: string; at: number }[]; truncated: boolean; uploads: string[] }
  }
  write: { params: { path: string; content: string }; result: { bytes: number } }
  edit: { params: { path: string; oldText: string; newText: string; replaceAll?: boolean }; result: { replacements: number } }
  bash: { params: { command: string; timeoutMs?: number }; result: { exitCode: number | null; signal: string | null; timedOut: boolean; output: string; omittedBytes: number } }
  secrets: { params: GuestSecrets; result: { credentials: number } }
  browser: { params: BrowserAction; result: { text: string; url: string; png?: string; omittedBytes?: number; page?: PageSnapshot } }
  git_inspect: { params: { repo: string; kind: "status" | "diff" }; result: { output: string; exitCode: number | null; truncated: boolean } }
  login_start: { params: { url?: string }; result: { ok: true } }
  vnc_connect: { params: { marker: string }; result: { ok: true } }
  storage_state: { params: Record<string, never>; result: { cookies: unknown[]; origins: unknown[] } }
  web_sites: { params: { sites: GuestSite[] }; result: { sites: Record<string, SiteStatus> } }
  web_restart: { params: { id: string; waitMs: number }; result: SiteStatus }
  web_shutdown: { params: Record<string, never>; result: { ok: true } }
}

export type GuestSite = { id: string; port: number; command: string; cwd: string; env: Record<string, string> }
export type SiteStatus = { state: "starting" | "running" | "crash_loop" | "exited"; exitCode: number | null; signal: string | null }
export type ExecEvent = ({ event: "site"; id: string } & SiteStatus) | { event: "log"; id: string; stream: "out" | "err"; text: string }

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

export const EXEC_PROTOCOL = 4

export type PageSnapshot = { title: string; text: string; omittedBytes: number; elements: { selector: string; kind: string; label: string; value: string }[] }

export const TOOL_RESULT_CAP = 64 * 1024
const BINARY_SNIFF_BYTES = 8192

export const looksBinary = (data: Buffer) => data.subarray(0, BINARY_SNIFF_BYTES).includes(0)

export const TOO_MUCH_SITE_DATA = "This browser holds too much site data to save. Close it, open a new one and visit only the site you are signing in to."

export function keepEnds(text: string, cap: number): { text: string; omittedBytes: number } {
  const bytes = Buffer.from(text)
  if (bytes.length <= cap) return { text, omittedBytes: 0 }
  return { text: bytes.subarray(0, cap / 2).toString() + bytes.subarray(bytes.length - cap / 2).toString(), omittedBytes: bytes.length - cap }
}

export function capText(text: string, omittedBytes = 0, cap = TOOL_RESULT_CAP): string {
  const bytes = Buffer.from(text)
  if (bytes.length <= cap && omittedBytes === 0) return text
  const half = Math.min(cap / 2, Math.floor(bytes.length / 2))
  const head = bytes.subarray(0, half).toString().replace(/�$/, "")
  const tail = bytes.subarray(bytes.length - half).toString().replace(/^�/, "")
  return `${head}\n...[truncated ${bytes.length - 2 * half + omittedBytes} bytes]...\n${tail}`
}
