import type { SiteLogLine, SiteLogs } from "../../shared/model.ts"
import { MAX_LOG_LINES } from "../../shared/web.ts"
import type { Scrubber } from "../runtime.ts"

const LOG_BYTES = 256 * 1024
const PARTIAL_LINE_BYTES = 8 * 1024

export type ProcessLog = { workspaceId: string; lines: SiteLogLine[]; bytes: number; next: number; partial: { out: string; err: string }; privateEnv: boolean }

export function appendProcessLog(
  logs: Map<string, ProcessLog>,
  id: string,
  source: { workspaceId: string; scrubber: Scrubber; privateEnv: boolean },
  stream: "out" | "err",
  text: string,
): void {
  let log = logs.get(id)
  if (!log) logs.set(id, (log = { workspaceId: source.workspaceId, lines: [], bytes: 0, next: 1, partial: { out: "", err: "" }, privateEnv: false }))
  if (source.privateEnv) log.privateEnv = true
  const { scrubber } = source
  const pieces = (log.partial[stream] + text).split("\n")
  log.partial[stream] = pieces.pop()!
  if (log.partial[stream].length > PARTIAL_LINE_BYTES + scrubber.longest()) {
    const scrubbed = scrubber.scrub(log.partial[stream])
    const cut = Math.max(0, scrubbed.length - scrubber.longest())
    pieces.push(scrubbed.slice(0, cut))
    log.partial[stream] = scrubbed.slice(cut)
  }
  const at = new Date().toISOString()
  for (const piece of pieces) {
    const line = scrubber.scrub(piece.replace(/\r$/, ""))
    log.lines.push({ seq: log.next++, at, stream, text: line })
    log.bytes += Buffer.byteLength(line)
  }
  while (log.lines.length > MAX_LOG_LINES || log.bytes > LOG_BYTES) log.bytes -= Buffer.byteLength(log.lines.shift()!.text)
}

export function readProcessLog(logs: Map<string, ProcessLog>, id: string, after = 0): SiteLogs {
  const log = logs.get(id)
  return log ? { lines: log.lines.filter((line) => line.seq > after), next: log.next } : { lines: [], next: 1 }
}
