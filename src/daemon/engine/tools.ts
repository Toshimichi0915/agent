import { basename } from "node:path"
import { z } from "zod"

import { serviceSpec } from "../../shared/api.ts"
import { changedKeys } from "../../shared/changes.ts"
import {
  BASH_INLINE_HEAD,
  BASH_INLINE_TAIL,
  capSplit,
  capText,
  excerptLine,
  PAGE_BYTES,
  pageLines,
  prettyJson,
  truncateLine,
  type ExecMethods,
  type PageSnapshot,
} from "../../shared/exec.ts"
import type { ApprovalKind, ApprovalReview, ContextSnapshot, ScheduleSpec, ServiceRestart, Settings, SiteLogs } from "../../shared/model.ts"
import {
  DEFAULT_STOP_GRACE_S,
  MAX_PORTS,
  MAX_STOP_GRACE_S,
  MIN_SERVICE_MEMORY_MB,
  MIN_STOP_GRACE_S,
  quoteArgs,
  serviceAddresses,
} from "../../shared/services.ts"
import { checkStatusText, notRestartedText, webErrorText } from "../../shared/wording.ts"
import type { Ctx } from "../context.ts"
import { recordAccess, type Access } from "../core/access.ts"
import { getLabeled, getWorkspace, usable } from "../core/acl.ts"
import { dataSourceList, dataSourceRead, dataSourceReadAttachment, dataSourceSearch } from "../core/broker.ts"
import { onlySwitchesOff } from "../core/change-requests.ts"
import { piFlagged, piWarning } from "../core/pi.ts"
import { readProcessLog } from "../core/process-logs.ts"
import { envCollision } from "../core/resources.ts"
import { appendEvent, getSession, subagentsBusy } from "../core/sessions.ts"
import type { UploadRow } from "../core/uploads.ts"
import { spend, type Cost } from "../core/usage.ts"
import { json } from "../db/index.ts"
import type { CredentialRow, McpServerRow, ScheduleRow, ServiceRow, SessionRow, UserSkillRow, WebSiteRow, WorkspaceRow } from "../db/rows.ts"
import { ApiError } from "../errors.ts"
import type { LlmTool } from "../llm/index.ts"
import type { CachedWebPage } from "../runtime.ts"
import {
  checkService,
  checkServiceChange,
  findService,
  getService,
  restartContainer,
  serviceLogsArePrivate,
  serviceSettingsOf,
  volumeNamed,
  volumeViews,
  type ServiceInput,
} from "../services/services.ts"
import { siteUrl } from "../web/auth.ts"
import { readLog, restartSiteProcess } from "../web/sandbox.ts"
import { checkSite, findSite, getSite, siteSettings, webLogsArePrivate } from "../web/sites.ts"
import { openApproval } from "./approvals.ts"
import { resultText, runsOf } from "./checks.ts"
import { cleanIntent, prescan, type Subject } from "./classifier.ts"
import { activeActor, bashTargets, wrap } from "./instructions.ts"
import {
  fieldName,
  hideWorkspaceSecrets,
  namesOf,
  REVOKED,
  scheduleFields,
  scheduleItem,
  serviceFields,
  serviceItem,
  siteFields,
  siteItem,
} from "./listings.ts"
import { MAX_PLAN_BYTES } from "./mounts.ts"
import { CHECK_DEFAULTS, checkSchedule, getSchedule, hasCheck, nextRuns, requireFreeName, scheduleSettings } from "./schedules.ts"
import { scrubberOf } from "./scrub.ts"
import { SecretSyncFailed } from "./vms.ts"
import { extractFromPage, searchPage, webFetchCached, webSearch } from "./web.ts"

export type ToolResult = {
  text: string
  isError?: boolean
  refused?: boolean
  invalid?: boolean
  image?: { mimeType: string; data: Buffer }
  paused?: boolean
  public?: boolean
  targets?: string[]
  cost?: Cost
}
export type Call = {
  ctx: Ctx
  sessionId: string
  callId: string
  signal: AbortSignal
  subagentRunId?: string
  guest<M extends keyof ExecMethods>(method: M, params: ExecMethods[M]["params"]): Promise<ExecMethods[M]["result"]>
}
export type Tool = {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  invalid?(args: unknown): string | null
  run(args: unknown, call: Call): Promise<ToolResult>
}

const PAGE_TEXT_CAP = 40 * 1024
const PAGE_ELEMENTS_CAP = 16 * 1024
const PAGE_LABEL_CHARS = 80

export const PLAN_SECTIONS = ["Summary", "Actions", "Declassified Facts", "Requested Credentials & MCP Servers"]

const fail = (text: string): ToolResult => ({ text, isError: true })
const live = (call: Call) => getSession(call.ctx, call.sessionId)!

export function toolSchema(tools: Tool[]): LlmTool[] {
  return tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: { type: "object", ...tool.inputSchema, $schema: undefined } }))
}

export function tool<S extends z.ZodType>(
  name: string,
  description: string,
  schema: S,
  run: (args: z.infer<S>, call: Call) => Promise<ToolResult> | ToolResult,
): Tool {
  return {
    name,
    description,
    inputSchema: z.toJSONSchema(schema) as Record<string, unknown>,
    invalid(raw) {
      const parsed = schema.safeParse(raw)
      return parsed.success ? null : `Invalid arguments.\n${z.prettifyError(parsed.error)}`
    },
    async run(raw, call) {
      return run(schema.parse(raw), call)
    },
  }
}

export async function untrusted(
  call: Call,
  access: Omit<Access, "piFlagged">,
  source: string,
  text: string,
  omittedBytes = 0,
  preflagged = false,
): Promise<string> {
  const session = live(call)
  const shown = capText(scrubberOf(call.ctx, session.id).scrub(text), omittedBytes)
  const flagged =
    preflagged ||
    (await piFlagged(call.ctx, {
      workspaceId: session.workspace_id,
      sessionId: session.id,
      subagentRunId: call.subagentRunId,
      source,
      text: shown,
      integrity: access.integrity,
      signal: call.signal,
    }))
  recordAccess(call.ctx, session.id, { ...access, piFlagged: flagged })
  return flagged ? `${piWarning(source)}\n${shown}` : shown
}

export function renderSnapshot(page: PageSnapshot, url: string): string {
  const lines: string[] = []
  let bytes = 0
  for (const element of page.elements) {
    const [label, value] = [element.label, element.value].map((text) => text.slice(0, PAGE_LABEL_CHARS))
    const line = `${element.selector} — ${element.kind}${label ? ` "${label}"` : ""}${value ? ` = "${value}"` : ""}`
    bytes += Buffer.byteLength(line) + 1
    if (bytes > PAGE_ELEMENTS_CAP) break
    lines.push(line)
  }
  const omitted = page.elements.length - lines.length
  return [
    `${page.title || "(untitled)"}\n${url}`,
    capText(page.text, page.omittedBytes, PAGE_TEXT_CAP) || "(the page has no visible text)",
    `Interactive elements (CSS selector — kind "label" = "value"):\n${lines.join("\n") || "(none)"}${omitted > 0 ? `\n...[${omitted} more not listed]` : ""}`,
  ].join("\n\n")
}

function workspaceText(call: Call, text: string, uploads: string[]): string {
  const session = live(call)
  const warnings: string[] = []
  for (const path of new Set(uploads)) {
    const stored = basename(path)
    const row = call.ctx.db.get<UploadRow>("SELECT * FROM workspace_uploads WHERE workspace_id = ? AND stored_name = ?", session.workspace_id, stored)
    recordAccess(call.ctx, session.id, {
      kind: "upload",
      ref: row?.id ?? stored,
      confidentiality: "PUBLIC",
      integrity: "TAINTED",
      piFlagged: !!row?.pi_flagged,
    })
    if (row?.pi_flagged) warnings.push(piWarning(`/uploads/${stored}`))
  }
  return [...warnings, text].join("\n")
}

type FileMethod = "read" | "ls" | "glob" | "grep" | "bash" | "write" | "edit"

async function guest<M extends FileMethod>(call: Call, method: M, params: ExecMethods[M]["params"]): Promise<ExecMethods[M]["result"]> {
  const session = live(call)
  if (session.mode === "plan" && !session.workspace_read)
    call.ctx.db.tx(() => call.ctx.db.run("UPDATE sessions SET workspace_read = 1 WHERE id = ?", session.id))
  return call.guest(method, session.cwd ? { ...params, cwd: session.cwd } : params)
}

const targetsOf = (result: { target?: string }) => (result.target ? [result.target] : [])

const path = z.string().describe("Absolute path, or a path relative to the working directory.")

const READ_TOOLS: Tool[] = [
  tool(
    "Read",
    "Read a text file. Returns numbered lines, up to 400 lines / ~20 KB per call.",
    z.object({
      path,
      offset: z.number().int().min(1).optional().describe("First line to return (1-based)."),
      limit: z.number().int().min(1).optional().describe("Maximum number of lines (default 400; output is also capped at ~20 KB per call)."),
    }),
    async (args, call) => {
      const result = await guest(call, "read", args)
      const start = args.offset ?? 1
      if (!result.content) {
        const empty =
          result.totalLines > 0 && start > result.totalLines
            ? `(offset ${start} is past the end of the file, which has ${result.totalLines} line${result.totalLines === 1 ? "" : "s"})`
            : "(empty file)"
        return { text: workspaceText(call, empty, result.uploads), targets: targetsOf(result) }
      }
      const scrubbed = scrubberOf(call.ctx, call.sessionId).scrub(result.content)
      const cut =
        !scrubbed.includes("\n") && Buffer.byteLength(scrubbed) > PAGE_BYTES ? truncateLine(scrubbed, PAGE_BYTES) : { line: scrubbed, truncated: false }
      const shownLines = cut.line.split("\n").length
      const end = result.shownEnd ?? start + shownLines - 1
      const more = end < result.totalLines
      const lineTruncated = !!result.lineTruncated || cut.truncated
      const note =
        more || lineTruncated
          ? `\n[Showing lines ${start}-${end} of ${result.totalLines}${lineTruncated ? " (a long line was shortened; use Grep or Bash to inspect it)" : ""}${more ? `; pass offset=${end + 1} to read more` : ""}]`
          : ""
      return { text: workspaceText(call, cut.line + note, result.uploads), targets: targetsOf(result) }
    },
  ),
  tool("LS", "List a directory.", z.object({ path: path.optional() }), async (args, call) => {
    const result = await guest(call, "ls", args)
    const lines = result.entries.map((entry) =>
      entry.type === "dir" ? `${entry.name}/` : entry.type === "file" ? `${entry.name} (${entry.size} bytes)` : `${entry.name} (${entry.type})`,
    )
    if (result.truncated) lines.push("[more entries not shown]")
    return { text: workspaceText(call, lines.join("\n") || "(empty directory)", result.uploads), targets: targetsOf(result) }
  }),
  tool(
    "Glob",
    "Find files by glob pattern (for example **/*.ts), newest first.",
    z.object({ pattern: z.string(), path: path.optional().describe("Directory to search in (default: the working directory).") }),
    async (args, call) => {
      const result = await guest(call, "glob", args)
      return {
        text: workspaceText(
          call,
          [...result.paths, ...(result.truncated ? ["[more matches not shown; narrow the path or the pattern]"] : [])].join("\n") || "No files matched.",
          result.uploads,
        ),
        targets: targetsOf(result),
      }
    },
  ),
  tool(
    "Grep",
    "Search file contents with a regular expression.",
    z.object({
      pattern: z.string(),
      path: path.optional().describe("File or directory to search in (default: the working directory)."),
      glob: z.string().optional().describe("Only search files matching this glob."),
      ignore_case: z.boolean().optional(),
      max_results: z.number().int().min(1).max(2000).optional().describe("Maximum number of matches (default 100; output is also capped at ~20 KB)."),
    }),
    async (args, call) => {
      const result = await guest(call, "grep", {
        pattern: args.pattern,
        path: args.path,
        glob: args.glob,
        ignoreCase: args.ignore_case,
        maxResults: args.max_results,
      })
      const scrubber = scrubberOf(call.ctx, call.sessionId)
      const lines: string[] = []
      let used = 0
      let byteCapped = false
      for (const match of result.matches) {
        const line = `${match.path}:${match.line}: ${excerptLine(scrubber.scrub(match.text), scrubber.scrub(match.text.slice(0, match.at)).length)}`
        const add = Buffer.byteLength(line) + (lines.length ? 1 : 0)
        if (lines.length > 0 && used + add > PAGE_BYTES) {
          byteCapped = true
          break
        }
        lines.push(line)
        used += add
      }
      if (!lines.length) {
        const empty = result.truncated
          ? "No matches found before reaching the search limit; narrow the path, glob or pattern to search the rest."
          : "No matches."
        return { text: workspaceText(call, empty, result.uploads), targets: targetsOf(result) }
      }
      if (result.truncated || byteCapped)
        lines.push(
          `[Showing ${lines.length} match${lines.length === 1 ? "" : "es"} (more matches not shown); narrow the path, glob or pattern to see the rest]`,
        )
      return { text: workspaceText(call, lines.join("\n"), result.uploads), targets: targetsOf(result) }
    },
  ),
  tool(
    "Bash",
    "Run a shell command in the working directory and return its combined output. Long output is shortened inline and saved to a temporary file inside the sandbox for Read or Grep.",
    z.object({ command: z.string(), timeout_ms: z.number().int().min(1000).optional().describe("Default 120000.") }),
    async (args, call) => {
      const result = await guest(call, "bash", { command: args.command, timeoutMs: args.timeout_ms })
      const status = result.timedOut ? "[timed out]" : result.signal ? `[killed by ${result.signal}]` : `[exit code ${result.exitCode}]`
      const scrubbed = scrubberOf(call.ctx, call.sessionId).scrub(result.output)
      const shown = capSplit(scrubbed, BASH_INLINE_HEAD, BASH_INLINE_TAIL, result.omittedBytes)
      const shortened = shown !== scrubbed || result.omittedBytes > 0
      const what = result.spillTruncated ? "First 4 MB of output" : "Full output"
      const spill = result.spillPath
        ? shortened
          ? `\n[Output was shortened${result.totalBytes ? ` (${Math.max(1, Math.ceil(result.totalBytes / 1024))} KB total)` : ""}. ${what} saved to ${result.spillPath}; use Read or Grep to inspect it.]`
          : `\n[${what} also saved to ${result.spillPath}.]`
        : ""
      const ok = result.exitCode === 0
      return {
        text: workspaceText(call, `${shown}${spill}\n${status}`.trimStart(), []),
        isError: !ok,
        targets: ok ? bashTargets(args.command, live(call).cwd) : [],
      }
    },
  ),
]

const WRITE_TOOLS: Tool[] = [
  tool(
    "Write",
    "Create or overwrite a file inside /workspace. Relative paths start at the working directory.",
    z.object({ path, content: z.string() }),
    async (args, call) => {
      const result = await guest(call, "write", args)
      return { text: `Wrote ${result.bytes} bytes to ${args.path}.`, targets: targetsOf(result) }
    },
  ),
  tool(
    "Edit",
    "Replace text in a file inside /workspace. old_text must match exactly once unless replace_all is set.",
    z.object({ path, old_text: z.string(), new_text: z.string(), replace_all: z.boolean().optional() }),
    async (args, call) => {
      const result = await guest(call, "edit", { path: args.path, oldText: args.old_text, newText: args.new_text, replaceAll: args.replace_all })
      return { text: `Replaced ${result.replacements} occurrence${result.replacements === 1 ? "" : "s"} in ${args.path}.`, targets: targetsOf(result) }
    },
  ),
]

const DATA_SOURCE_TOOLS: Tool[] = [
  tool("data_source_list", "List the data sources available in this workspace.", z.object({}), (_args, call) =>
    dataSourceList(call.ctx, call.sessionId, { signal: call.signal, subagentRunId: call.subagentRunId }),
  ),
  tool(
    "data_source_search",
    'Search data sources by keyword and meaning. Returns JSON hits with line-numbered snippets and a lines range (e.g. "42-50"); pass a line number as start_line to data_source_read (omit end_line or pad the range for full context).',
    z.object({
      q: z
        .string()
        .min(1)
        .refine((s) => s.trim().length > 0 && !s.includes("\0") && Buffer.byteLength(s) <= 1024, "q must be 1-1024 bytes, non-blank, without NUL characters.")
        .describe('2-4 core nouns or identifiers; supports OR (synonyms/bilingual terms), "exact phrase", and -exclude.'),
      data_source_id: z.string().optional().describe("Limit the search to one data source (id or name)."),
      author: z
        .string()
        .refine((s) => !s.includes("\0") && Buffer.byteLength(s) <= 200, "author can be up to 200 bytes without NUL characters.")
        .optional()
        .describe("Exact author filter (case-insensitive)."),
      since: z.string().optional().describe("ISO date or timestamp: only documents at or after it."),
      until: z.string().optional().describe("ISO date or timestamp: only documents at or before it."),
      limit: z.number().int().min(1).max(50).optional().describe("Maximum hits to return (1-50, default 20)."),
    }),
    (args, call) =>
      dataSourceSearch(
        call.ctx,
        call.sessionId,
        { q: args.q, dataSourceId: args.data_source_id, author: args.author, since: args.since, until: args.until, limit: args.limit },
        { signal: call.signal, subagentRunId: call.subagentRunId },
      ),
  ),
  tool(
    "data_source_read",
    "Read a document from a data source. Returns numbered lines, up to 400 lines / ~20 KB per call.",
    z
      .object({
        data_source_id: z.string(),
        doc_id: z.string(),
        start_line: z.number().int().min(1).optional().describe("First line to return (1-based)."),
        end_line: z.number().int().min(1).optional().describe("Last line to return (inclusive)."),
        limit: z.number().int().min(1).optional().describe("Maximum number of lines (default 400; capped at ~20 KB)."),
      })
      .refine((a) => a.end_line === undefined || a.start_line === undefined || a.end_line >= a.start_line, "end_line must be at least start_line."),
    (args, call) =>
      dataSourceRead(
        call.ctx,
        call.sessionId,
        {
          dataSourceId: args.data_source_id,
          docId: args.doc_id,
          startLine: args.start_line,
          endLine: args.end_line,
          limit: args.limit,
        },
        { signal: call.signal, subagentRunId: call.subagentRunId },
      ),
  ),
  tool(
    "data_source_read_attachment",
    "Read an attachment of a document. Images are shown to you; text attachments return numbered lines (up to 400 lines / ~20 KB per call); other binary files return metadata only.",
    z
      .object({
        data_source_id: z.string(),
        doc_id: z.string(),
        attachment_id: z.string(),
        start_line: z.number().int().min(1).optional().describe("First line to return for text attachments (1-based)."),
        end_line: z.number().int().min(1).optional().describe("Last line to return for text attachments (inclusive)."),
        limit: z.number().int().min(1).optional().describe("Maximum number of lines for text attachments (default 400; capped at ~20 KB)."),
      })
      .refine((a) => a.end_line === undefined || a.start_line === undefined || a.end_line >= a.start_line, "end_line must be at least start_line."),
    (args, call) =>
      dataSourceReadAttachment(
        call.ctx,
        call.sessionId,
        {
          dataSourceId: args.data_source_id,
          docId: args.doc_id,
          attachmentId: args.attachment_id,
          startLine: args.start_line,
          endLine: args.end_line,
          limit: args.limit,
        },
        { signal: call.signal, subagentRunId: call.subagentRunId },
      ),
  ),
]

const webAddress = z
  .url({ protocol: /^https?$/, error: "Give a full address that starts with http:// or https://." })
  .refine((url) => !URL.parse(url)?.username && !URL.parse(url)?.password, "Addresses with a user name or password in them can't be fetched.")

const webFetchArgs = z
  .object({
    url: webAddress,
    start_line: z.number().int().min(1).optional().describe("First line to return (1-based)."),
    limit: z.number().int().min(1).max(2000).optional().describe("Maximum number of lines to return (default 400; output is also capped at ~20 KB)."),
    pattern: z
      .string()
      .min(1)
      .max(500)
      .refine((s) => s.trim().length > 0, "Pattern must not be blank.")
      .optional()
      .describe("Search within the fetched page (case-insensitive regular expression) and return matching lines with context."),
    prompt: z
      .string()
      .min(1)
      .max(2000)
      .refine((s) => s.trim().length > 0, "Prompt must not be blank.")
      .optional()
      .describe("Question for a fast model to extract only the relevant facts, code or links from the page."),
  })
  .refine((a) => !(a.pattern && a.prompt), "Use either pattern or prompt, not both.")
  .refine((a) => !(a.prompt && (a.start_line !== undefined || a.limit !== undefined)), "Don't combine prompt with start_line or limit.")
  .refine((a) => !(a.pattern && (a.start_line !== undefined || a.limit !== undefined)), "Don't combine pattern with start_line or limit.")
  .superRefine((a, ctx) => {
    if (!a.pattern) return
    try {
      new RegExp(a.pattern, "i")
    } catch (error) {
      ctx.addIssue({ code: "custom", path: ["pattern"], message: `Invalid regular expression: ${(error as Error).message}` })
    }
  })

function formatWebPage(page: CachedWebPage, args: { start_line?: number; limit?: number }): string {
  const view = pageLines(page.text, { start: args.start_line, limit: args.limit, maxBytes: PAGE_BYTES })
  if (!view.content) {
    return view.totalLines > 0 && view.shownStart > view.totalLines
      ? `(start_line ${view.shownStart} is past the end of the page, which has ${view.totalLines} line${view.totalLines === 1 ? "" : "s"})`
      : "(empty page)"
  }
  const more = view.shownEnd < view.totalLines
  if (!more && !view.lineTruncated) return view.content
  const kb = Math.max(1, Math.ceil(page.bytes / 1024))
  const actions = more
    ? `pass start_line=${view.shownEnd + 1}, pattern="..." to search, or prompt="..." to summarize`
    : `pass pattern="..." to search or prompt="..." to summarize`
  return `${view.content}\n[Showing lines ${view.shownStart}-${view.shownEnd} of ${view.totalLines} (${kb} KB total)${view.lineTruncated ? "; a long line was shortened" : ""}; ${actions}.]`
}

const WEB_TOOLS: Tool[] = [
  tool("web_search", "Search the public web.", z.object({ query: z.string().min(1) }), async (args, call) => {
    const text = await webSearch(call.ctx, args.query, call.signal)
    return { text: await untrusted(call, { kind: "web", ref: "web_search", confidentiality: "PUBLIC", integrity: "TAINTED" }, "web search results", text) }
  }),
  tool(
    "web_fetch",
    "Fetch a web page or text document. Returns numbered lines (up to 400 lines / ~20 KB per call), or searches within the page with pattern, or extracts specific facts with prompt. Pages are briefly cached in this session for follow-up reads.",
    webFetchArgs,
    async (args, call) => {
      const session = live(call)
      const egress = session.mode === "plan" ? ({ allow: "none" } as const) : ({ allow: "workspace", workspaceId: session.workspace_id } as const)
      const page = await webFetchCached(call.ctx, session.id, session.mode, egress, args.url, call.signal)
      const access = { kind: "web" as const, ref: page.host, confidentiality: "PUBLIC" as const, integrity: "TAINTED" as const }
      const scrubber = scrubberOf(call.ctx, session.id)
      const rawScrubbed = scrubber.scrub(page.text)
      const prepared = page.formatType !== undefined ? scrubber.scrub(prettyJson(rawScrubbed, page.formatType)) : rawScrubbed
      const scrubbedPage: CachedWebPage = prepared === page.text ? page : { ...page, text: prepared, bytes: Buffer.byteLength(prepared) }
      if (scrubbedPage.nonText || !scrubbedPage.text.trim()) {
        return { text: await untrusted(call, access, page.host, scrubbedPage.nonText ? scrubbedPage.text : "(empty page)") }
      }
      if (args.prompt) {
        const extracted = await extractFromPage(call.ctx, session, page.finalUrl, scrubbedPage.text, args.prompt, call.signal)
        if (extracted.text !== null) {
          const notes = [
            ...(extracted.truncatedInput ? ["[Only the first portion of this long page was summarized; use pattern or start_line to inspect the rest.]"] : []),
            ...(extracted.truncatedOutput
              ? ['[The summary reached the output limit and was cut off; pass start_line=1 or pattern="..." to read the page directly.]']
              : []),
          ]
          return { text: await untrusted(call, access, page.host, [extracted.text, ...notes].join("\n"), 0, extracted.sourceFlagged) }
        }
        const fallback = formatWebPage(scrubbedPage, {})
        return {
          text: await untrusted(
            call,
            access,
            page.host,
            `[Could not summarize automatically (${extracted.reason}); showing the start of the page instead.]\n\n${fallback}`,
          ),
        }
      }
      if (args.pattern) {
        const found = await searchPage(scrubbedPage.text, args.pattern, call.signal)
        const linesLabel = `${found.totalLines} line${found.totalLines === 1 ? "" : "s"}`
        const detail = found.moreMatches ? `more matches not shown out of ${linesLabel}` : `context shortened out of ${linesLabel}`
        const body = !found.shownMatches
          ? `No lines matched the pattern (${linesLabel} total; try another pattern or call web_fetch with start_line=1).`
          : `${found.content}${found.truncated ? `\n[Showing ${found.shownMatches} matching line${found.shownMatches === 1 ? "" : "s"} (${detail}); narrow pattern or pass start_line to read around a match.]` : ""}`
        return { text: await untrusted(call, access, page.host, body) }
      }
      return { text: await untrusted(call, access, page.host, formatWebPage(scrubbedPage, args)) }
    },
  ),
]

const selector = z.string().describe("A CSS selector, or text=… to match visible text.")

function browserTool<S extends z.ZodType>(name: string, description: string, schema: S, action: (args: z.infer<S>) => ExecMethods["browser"]["params"]): Tool {
  return tool(name, description, schema, async (args, call) => {
    const page = (host: string, text: string, omittedBytes?: number) =>
      untrusted(
        call,
        { kind: "browser", ref: host, confidentiality: "PUBLIC", integrity: "TAINTED" },
        host === "browser" ? "the browser" : `the web page at ${host}`,
        text,
        omittedBytes,
      )
    try {
      const result = await call.guest("browser", action(args))
      const host = URL.canParse(result.url) ? new URL(result.url).hostname || "browser" : "browser"
      const text = result.page ? renderSnapshot(scrubberOf(call.ctx, call.sessionId).scrub(result.page), result.url) : result.text
      return {
        text: await page(host, text, result.omittedBytes),
        image: result.png ? { mimeType: "image/png", data: Buffer.from(result.png, "base64") } : undefined,
      }
    } catch (error) {
      if (call.signal.aborted || error instanceof SecretSyncFailed) throw error
      return { text: await page("browser", (error as Error).message || "The browser action failed."), isError: true }
    }
  })
}

const BROWSER_TOOLS: Tool[] = [
  browserTool("browser_navigate", "Open a URL in the browser.", z.object({ url: z.url() }), (args) => ({ action: "navigate", url: args.url })),
  browserTool("browser_click", "Click an element on the current page.", z.object({ selector }), (args) => ({ action: "click", selector: args.selector })),
  browserTool(
    "browser_type",
    "Type text into an input on the current page.",
    z.object({ selector, text: z.string(), submit: z.boolean().optional().describe("Press Enter afterwards.") }),
    (args) => ({
      action: "type",
      ...args,
    }),
  ),
  browserTool(
    "browser_eval",
    "Evaluate a JavaScript expression in the current page and return its JSON result.",
    z.object({ expression: z.string() }),
    (args) => ({ action: "eval", expression: args.expression }),
  ),
  browserTool("browser_snapshot", "Return the readable text and interactive elements of the current page.", z.object({}), () => ({ action: "snapshot" })),
  browserTool("browser_screenshot", "Take a screenshot of the current page.", z.object({ full_page: z.boolean().optional() }), (args) => ({
    action: "screenshot",
    fullPage: args.full_page,
  })),
]

export type Catalog = { credentials: CredentialRow[]; mcpServers: McpServerRow[] }

export function catalog(ctx: Ctx, w: WorkspaceRow): Catalog {
  const enabled = <T extends { id: string }>(kind: "credential" | "mcp_server", table: string) =>
    ctx.db
      .all<T>(
        `SELECT r.* FROM workspace_resources wr JOIN ${table} r ON r.id = wr.resource_id WHERE wr.workspace_id = ? AND wr.resource_kind = ? ORDER BY r.name`,
        w.id,
        kind,
      )
      .filter((row) => usable(ctx, w, kind, row.id))
  return { credentials: enabled<CredentialRow>("credential", "credentials"), mcpServers: enabled<McpServerRow>("mcp_server", "mcp_servers") }
}

function byName<T extends { name: string }>(rows: T[], names: string[], label: string): T[] {
  return [...new Set(names)].map((name) => {
    const row = rows.find((candidate) => candidate.name === name)
    if (!row) throw new Error(`There is no ${label} named "${name}" in this workspace. Available: ${rows.map((r) => r.name).join(", ") || "none"}.`)
    return row
  })
}

export function assertNoEnvCollision(ctx: Ctx, credentialIds: string[]): void {
  const clash = envCollision(ctx, credentialIds)
  if (clash) throw new Error(`Credentials "${clash.names[0]}" and "${clash.names[1]}" both set ${clash.key}, so they can't be used together.`)
}

const reason = z
  .string()
  .refine(
    (text) => text.trim().length > 0 && !text.includes("\0") && Buffer.byteLength(text) <= 2048,
    "reason must be 1-2048 bytes, non-blank, without NUL characters.",
  )
  .describe("Why this is needed. Shown to the person who approves.")

async function reviewed(call: Call, available: Catalog, subject: Subject): Promise<ApprovalReview> {
  const { ctx } = call
  const { cost, ...review } = await prescan(ctx, live(call), available, subject, call.signal)
  spend(ctx, live(call), cost)
  ctx.db.tx(() => appendEvent(ctx, live(call), "classifier_decision", { callId: call.callId, gate: "B", warnings: review.warnings.length }, cost))
  return review
}

const turnedOn = z.boolean().optional()

const given = <T extends object>(values: T) =>
  Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined)) as { [K in keyof T]?: Exclude<T[K], undefined> }

const orCleared = "Pass null to clear it."

const undescribed = <T extends z.ZodRawShape>(shape: T) =>
  Object.fromEntries(Object.entries(shape).map(([key, field]) => [key, (field as z.ZodType).meta({ description: undefined })])) as unknown as T

type Target = { id: string; name: string; enabled: number; revision: number }

async function askToChange<T extends object>(
  call: Call,
  change: {
    kind: ApprovalKind & `${string}_update`
    key: "schedule" | "site" | "service"
    target: Target
    reload: () => Target | undefined
    before: T
    resolve: () => T
    show: (settings: T) => Record<string, unknown>
    context?: Record<string, unknown>
    extra?: (after: T) => object
    reason: string
  },
): Promise<ToolResult> {
  const { ctx } = call
  const { target, before } = change
  const after = change.resolve()
  const session = live(call)
  const w = getWorkspace(ctx, session.workspace_id)!
  const hideSecrets = <V>(value: V) => hideWorkspaceSecrets(ctx, w, scrubberOf(ctx, session.id).scrub(value))
  const keys = changedKeys(before, after)
  if (!keys.length) return fail(`"${target.name}" already has these settings, so there is nothing to approve.`)
  const changed = keys.map((key) => fieldName(String(key)))
  const [current, resulting] = hideSecrets([change.show(before), change.show(after)])
  const withSecret = changed.filter((field) => JSON.stringify(resulting![field] ?? null).includes("[REDACTED:"))
  if (withSecret.length)
    return fail(
      `A secret or a hidden "[REDACTED:…]" value is in ${withSecret.join(", ")}, so the change can't be asked for this way. Put secrets in a credential, leave the setting out, or tell the user to change it in the Console.`,
    )
  const available = catalog(ctx, w)
  const names = (...fields: string[]) => fields.flatMap((field) => (resulting![field] as string | string[] | null | undefined) ?? [])
  const review = await reviewed(call, available, {
    kind: `${change.key === "site" ? "web-app" : change.key}-change`,
    text: JSON.stringify(
      {
        action: "update",
        changes: Object.fromEntries(changed.map((field) => [field, { before: current![field] ?? null, after: resulting![field] ?? null }])),
        resulting_settings: resulting,
        ...change.context,
      },
      null,
      1,
    ),
    credentials: names("credentials", "check_credentials", "registry_credential"),
    connectors: names("mcp_servers"),
  })
  const now = change.reload()
  if (!now) return fail(`"${target.name}" was deleted just now, so there is nothing left to change.`)
  if (now.revision !== target.revision || now.enabled !== target.enabled)
    return fail(`"${target.name}" was changed or restarted just now. Look at its settings again, then ask again if the change is still needed.`)
  change.resolve()
  const proposal = { ...after, ...change.extra?.(after), fromMode: session.mode, target: { id: target.id, revision: target.revision, before } }
  openApproval(ctx, live(call), change.kind, { callId: call.callId, [change.key]: proposal, reason: change.reason, review })
  return { text: "", paused: true }
}

const ACCESS_FIELDS = ["credentials", "check_credentials", "registry_credential", "mcp_servers"]

function requireAvailable(fields: Record<string, unknown>): void {
  const gone = ACCESS_FIELDS.find((field) => [fields[field]].flat().includes(REVOKED))
  if (!gone) return
  const isList = Array.isArray(fields[gone])
  throw new Error(
    `${gone} contains a ${gone === "mcp_servers" ? "connector" : "credential"} that is no longer available in this workspace (listed as "${REVOKED}"). ${isList ? "Pass the list again without it, or with a replacement." : "Pass null, or the name of another credential."}`,
  )
}

const SUBMIT_PLAN = tool(
  "submit_plan",
  `Ask the user to approve moving to Execution mode. The plan is the only thing carried over, so it must be self-contained. Markdown with these sections: ${PLAN_SECTIONS.join(", ")}.`,
  z.object({
    markdown: z.string().min(1),
    credentials: z.array(z.string()).default([]).describe("Names of credentials the Execution VM needs."),
    mcp_servers: z.array(z.string()).default([]).describe("Names of connectors (MCP servers) Execution needs."),
  }),
  async (args, call) => {
    const { ctx } = call
    const session = live(call)
    const w = getWorkspace(ctx, session.workspace_id)!
    const busy = subagentsBusy(ctx, session)
    if (busy) return fail(busy)
    if (Buffer.byteLength(args.markdown) > MAX_PLAN_BYTES) return fail("The plan is longer than 32 KB. Shorten it and submit again.")
    const missing = PLAN_SECTIONS.filter((section) => !new RegExp(`^#{1,6}\\s*${section.replace(/[&]/g, "\\$&")}\\s*$`, "im").test(args.markdown))
    if (missing.length) return fail(`The plan needs these Markdown headings: ${missing.join(", ")}.`)
    const available = catalog(ctx, w)
    const credentialIds = byName(available.credentials, args.credentials, "credential").map((row) => row.id)
    const mcpServerIds = byName(available.mcpServers, args.mcp_servers, "connector").map((row) => row.id)
    assertNoEnvCollision(ctx, credentialIds)
    const review = await reviewed(call, available, { kind: "plan", text: args.markdown, credentials: args.credentials, connectors: args.mcp_servers })
    openApproval(ctx, live(call), "plan_to_execution", { callId: call.callId, planMd: args.markdown, credentialIds, mcpServerIds, review })
    return { text: "", paused: true }
  },
)

const watchableDataSources = (ctx: Ctx, w: WorkspaceRow) =>
  ctx.db
    .all<{ id: string; name: string; kind: string }>(
      "SELECT d.id, d.name, d.kind FROM workspace_resources wr JOIN data_sources d ON d.id = wr.resource_id WHERE wr.workspace_id = ? AND wr.resource_kind = 'data_source' AND d.kind != 'workspace_logs' ORDER BY d.name",
      w.id,
    )
    .filter((dataSource) => usable(ctx, w, "data_source", dataSource.id))

const MODE_TEXT = {
  plan: "plan (each run plans, then waits for approval)",
  execution: "execution (each run acts right away)",
  script: "notify only (no agent run)",
}

function checkSummary(ctx: Ctx, w: WorkspaceRow, spec: ScheduleSpec): string[] {
  const config = spec.checkConfig ?? {}
  const expecting = () =>
    [
      `expecting status ${config.expectStatus ? `${config.expectStatus[0]}–${config.expectStatus[1]}` : "200–299"}`,
      config.expectSubstring ? `, containing "${config.expectSubstring}"` : "",
      config.failSubstring ? `, not containing "${config.failSubstring}"` : "",
    ].join("")
  const acts = `${spec.checkKind === "data_source" ? "acts on new items" : `acts after ${spec.triggerAfterFailures} failed check${spec.triggerAfterFailures === 1 ? "" : "s"} in a row`}, then ${spec.retriggerPolicy === "on_transition" ? "not again until a check passes" : spec.cooldownMin ? `at most once every ${spec.cooldownMin} min` : "every time"}, at most ${spec.maxTriggersPerDay} times a day`
  switch (spec.checkKind) {
    case "command":
      return [
        `check: run the command \`${spec.checkCommand}\` in /workspace/${spec.checkCwd === "." ? "" : spec.checkCwd} (time limit ${spec.checkTimeoutS} s); exit code 1 to 125 means a problem`,
        ...(spec.checkCredentialIds.length ? [`check credentials: ${namesOf(ctx, w, "credential", spec.checkCredentialIds).join(", ")}`] : []),
        acts,
      ]
    case "http":
      return [`check: ${config.method ?? "GET"} ${config.url ?? ""}, ${expecting()} (time limit ${spec.checkTimeoutS} s)`, acts]
    case "web_site":
      return [
        `check: web app ${(spec.checkWebSiteId && getSite(ctx, spec.checkWebSiteId)?.name) || "(not chosen)"} at path ${config.path ?? "/"}, ${expecting()}`,
        acts,
      ]
    case "data_source":
      return [
        `check: new items in data source ${(spec.checkDataSourceId && getLabeled(ctx, "data_source", spec.checkDataSourceId)?.name) || "(not chosen)"}${config.query ? ` matching "${config.query}"` : ""}`,
        acts,
      ]
    default:
      return []
  }
}

const scheduleRef = z.string().min(1).describe("The schedule's name or id, as schedule_list shows it.")

function scheduleOf(call: Call, ref: string): ScheduleRow {
  const schedule = call.ctx.db.get<ScheduleRow>(
    "SELECT * FROM schedules WHERE workspace_id = ? AND (id = ? OR name = ?) ORDER BY id = ? DESC LIMIT 1",
    live(call).workspace_id,
    ref,
    ref,
    ref,
  )
  if (!schedule) throw new Error(`This workspace has no schedule with the name or id "${ref}". Use schedule_list to find it.`)
  return schedule
}

const listed = (call: Call, w: WorkspaceRow, items: object): ToolResult => ({ text: JSON.stringify(hideWorkspaceSecrets(call.ctx, w, items), null, 2) })

const SCHEDULE_LIST = tool(
  "schedule_list",
  `List this workspace's schedules with their settings and the result of their latest check, to see what exists before asking for a new one or a change. "${REVOKED}" stands for something that is no longer available.`,
  z.object({ schedule: scheduleRef.optional().describe("Show only the schedule with this name or id.") }),
  (args, call) => {
    const { ctx } = call
    const w = getWorkspace(ctx, live(call).workspace_id)!
    if (args.schedule) return listed(call, w, scheduleItem(ctx, w, scheduleOf(call, args.schedule)))
    const rows = ctx.db.all<ScheduleRow>("SELECT * FROM schedules WHERE workspace_id = ? ORDER BY name, id", w.id)
    return rows.length
      ? listed(
          call,
          w,
          rows.map((row) => scheduleItem(ctx, w, row)),
        )
      : { text: "This workspace has no schedules yet." }
  },
)

const SCHEDULE_LOGS = tool(
  "schedule_logs",
  "Read the latest check results of a schedule, newest first, including the check's output.",
  z.object({
    schedule: scheduleRef,
    limit: z.number().int().min(1).max(50).default(10).describe("How many of the latest checks to return (default 10, at most 50)."),
  }),
  async (args, call) => {
    const { ctx } = call
    const w = getWorkspace(ctx, live(call).workspace_id)!
    const row = scheduleOf(call, args.schedule)
    if (row.check_kind === "none") return { text: `Schedule "${row.name}" has no check; it starts a run every time.` }
    const runs = runsOf(ctx, row.id, args.limit)
    if (!runs.length) return { text: `The check of schedule "${row.name}" has not run yet.` }
    const text = runs
      .map((run) => {
        const head = [
          `#${run.id} ${run.created}: ${checkStatusText(run.status, { mode: run.mode, kind: run.check_kind })}`,
          run.exit_code !== null ? resultText(run.check_kind, run.exit_code) : "",
          run.duration_ms ? `${run.duration_ms} ms` : "",
          run.repeat_count > 1 ? `repeated ${run.repeat_count} times until ${run.last_seen_at}` : "",
          run.dry_run ? "test run" : run.manual ? "run by hand" : "",
          run.triggered_session_id ? `started session ${run.triggered_session_id}` : "",
        ]
          .filter(Boolean)
          .join(", ")
        return [head, ...(run.error ? [`error: ${run.error}`] : []), ...(run.output ? [run.output] : [])].join("\n")
      })
      .join("\n\n---\n\n")
    const checkPrivate =
      json<string[]>(row.check_credential_ids).some((id) => getLabeled(ctx, "credential", id)?.confidentiality === "PRIVATE") ||
      (!!row.check_data_source_id && getLabeled(ctx, "data_source", row.check_data_source_id)?.confidentiality === "PRIVATE")
    const access = {
      kind: "schedule_logs" as const,
      ref: row.id,
      confidentiality: checkPrivate || runs.some((run) => run.confidentiality === "PRIVATE") ? ("PRIVATE" as const) : ("PUBLIC" as const),
      integrity: "TAINTED" as const,
    }
    return { text: await untrusted(call, access, `the check log of schedule ${row.name}`, hideWorkspaceSecrets(ctx, w, text)) }
  },
)

const checkConfigArg = z
  .object({
    url: z.string().optional().describe("http: the address to request."),
    method: z.enum(["GET", "HEAD"]).optional().describe("http: GET (default) or HEAD."),
    path: z.string().optional().describe("web_site: the path to request, for example /health (default /)."),
    expect_status: z
      .tuple([z.number().int(), z.number().int()])
      .optional()
      .describe("http, web_site: lowest and highest status that means healthy (default [200, 299])."),
    expect_substring: z.string().optional().describe("http, web_site: text the response must contain."),
    fail_substring: z.string().optional().describe("http, web_site: text that means a problem when the response contains it."),
    query: z.string().optional().describe("data_source: words new items must contain; leave out to act on every new item."),
  })
  .describe("Settings of an http, web_site or data_source check.")

const scheduleArgs = z.object({
  name: z.string().min(1).max(64),
  mode: z
    .enum(["plan", "execution", "script"])
    .describe(
      "plan: each run plans, then waits for a person to approve before acting. execution: each run acts right away with the credentials and connectors listed here. script: never starts the agent; only notifies the Workspace Admins when the check finds a problem (needs a check).",
    ),
  prompt: z.string().describe("What each run should do. Required unless mode is script, where it must be left out."),
  credentials: z.array(z.string()).describe("Names of credentials each run needs (execution mode only)."),
  mcp_servers: z.array(z.string()).describe("Names of connectors each run needs (execution mode only)."),
  check_kind: z
    .enum(["none", "command", "http", "web_site", "data_source"])
    .describe(
      "What to check before starting a run (default none: run every time). command: run check_command in a sandbox with /workspace; exit code 0 is healthy, 1 to 125 is a problem. http: request check_config.url. web_site: request a web app hosted from this workspace. data_source: look for new items in a data source.",
    ),
  check_command: z.string().describe("command check: the shell command to run."),
  check_cwd: z.string().describe("command check: folder inside /workspace to run it in (default .)."),
  check_timeout_s: z.number().int().min(5).max(300).describe("command, http and web_site checks: time limit in seconds (default 30)."),
  check_config: checkConfigArg,
  check_web_site: z.string().describe("web_site check: the web app's name or id, from web_list."),
  check_data_source: z.string().describe("data_source check: the data source's name."),
  check_credentials: z.array(z.string()).describe("command check: names of credentials the check command needs."),
  trigger_after_failures: z.number().int().min(1).describe("Act only after this many failed checks in a row (default 1; must be 1 for data_source checks)."),
  cooldown_min: z.number().int().min(0).describe("Minutes to wait before acting again while the problem lasts (default 15)."),
  retrigger_policy: z
    .enum(["cooldown", "on_transition"])
    .describe("cooldown (default): act again after cooldown_min. on_transition: act once, then not again until a check passes (not for data_source checks)."),
  max_triggers_per_day: z.number().int().min(1).describe("Most times to act per day, counted in UTC (default 20)."),
  rrule: z
    .string()
    .max(1000)
    .describe(
      "RFC 5545 recurrence rule, for example FREQ=WEEKLY;BYDAY=MO;BYHOUR=9;BYMINUTE=0. Runs that come too close together are refused with the server's minimum interval; schedules with a check may run more often.",
    ),
  dtstart: z.string().describe("First occurrence as a local date and time, for example 2026-01-05T09:00:00."),
  tzid: z.string().describe("IANA time zone of dtstart, for example Europe/Berlin."),
  max_runtime_min: z.number().int().min(1).max(1440).describe("Time limit of one run in minutes (default 30)."),
})
type ScheduleArgs = { [K in keyof z.infer<typeof scheduleArgs>]?: z.infer<typeof scheduleArgs>[K] | null }

function scheduleSpecFrom(ctx: Ctx, w: WorkspaceRow, args: ScheduleArgs): Partial<ScheduleSpec> {
  const available = catalog(ctx, w)
  const credentials = (names: string[] | null | undefined) => names && byName(available.credentials, names, "credential").map((row) => row.id)
  const site = args.check_web_site ? findSite(ctx, w.id, args.check_web_site) : null
  if (args.check_web_site && !site) throw new Error(`This workspace hosts no web app named "${args.check_web_site}". Use web_list to find it.`)
  const dataSources = watchableDataSources(ctx, w)
  const [dataSource] = args.check_data_source ? byName(dataSources, [args.check_data_source], "data source") : []
  const config = args.check_config
  return given({
    name: args.name?.trim(),
    mode: args.mode ?? undefined,
    prompt: args.prompt === null ? "" : args.prompt,
    credentialIds: credentials(args.credentials) ?? undefined,
    mcpServerIds: args.mcp_servers ? byName(available.mcpServers, args.mcp_servers, "connector").map((row) => row.id) : undefined,
    rrule: args.rrule ?? undefined,
    dtstart: args.dtstart ?? undefined,
    tzid: args.tzid ?? undefined,
    maxRuntimeMin: args.max_runtime_min ?? undefined,
    checkKind: args.check_kind ?? undefined,
    checkCommand: args.check_command === null ? "" : args.check_command,
    checkCwd: args.check_cwd ?? undefined,
    checkTimeoutS: args.check_timeout_s ?? undefined,
    checkCredentialIds: credentials(args.check_credentials) ?? undefined,
    checkConfig:
      config &&
      given({
        url: config.url,
        method: config.method,
        path: config.path,
        expectStatus: config.expect_status,
        expectSubstring: config.expect_substring,
        failSubstring: config.fail_substring,
        query: config.query,
      }),
    checkWebSiteId: args.check_web_site === undefined ? undefined : (site?.id ?? null),
    checkDataSourceId: args.check_data_source === undefined ? undefined : (dataSource?.id ?? null),
    triggerAfterFailures: args.trigger_after_failures ?? undefined,
    cooldownMin: args.cooldown_min ?? undefined,
    retriggerPolicy: args.retrigger_policy ?? undefined,
    maxTriggersPerDay: args.max_triggers_per_day ?? undefined,
  })
}

function requireCheckTarget(ctx: Ctx, w: WorkspaceRow, spec: ScheduleSpec): void {
  if (spec.checkKind === "data_source" && (!spec.checkDataSourceId || !usable(ctx, w, "data_source", spec.checkDataSourceId))) {
    const available = watchableDataSources(ctx, w).map((d) => `${d.name} (${d.kind})`)
    throw new Error(`Name the data source to watch in check_data_source. Available: ${available.join(", ") || "none"}.`)
  }
  if (spec.checkKind !== "web_site") return
  if (!ctx.config.web.base_domain) throw new Error(`Web app checks can't run. ${webErrorText("hosting_off")}`)
  if (!spec.checkWebSiteId) throw new Error("Name the web app to check in check_web_site. Use web_list to find it.")
}

const REQUEST_SCHEDULE = tool(
  "request_schedule",
  "Ask a Workspace Admin to approve a new recurring task. A schedule can start the agent every time, start it only when a check finds a problem, or only notify the admins when a check finds a problem (mode script). Every agent run starts a fresh session that knows only the prompt and the check's output, so the prompt must be self-contained.",
  scheduleArgs.partial().required({ name: true, mode: true, rrule: true, dtstart: true, tzid: true }).extend({ reason: reason.optional() }),
  async (args, call) => {
    const { ctx } = call
    const session = live(call)
    const w = getWorkspace(ctx, session.workspace_id)!
    const spec: ScheduleSpec = {
      ...CHECK_DEFAULTS,
      ...{ name: args.name, mode: args.mode, rrule: args.rrule, dtstart: args.dtstart, tzid: args.tzid },
      ...{ prompt: "", credentialIds: [], mcpServerIds: [], maxRuntimeMin: 30 },
      ...scheduleSpecFrom(ctx, w, args),
    }
    requireCheckTarget(ctx, w, spec)
    const sameName = ctx.db.get<ScheduleRow>("SELECT * FROM schedules WHERE workspace_id = ? AND name = ?", w.id, spec.name)
    if (sameName)
      return fail(
        `This workspace already has a schedule named "${sameName.name}". To change that one, use request_schedule_update; otherwise choose a different name.`,
      )
    const proposal = scheduleSettings(checkSchedule(ctx, w, { ...spec, enabled: true }))
    const { credentialIds, mcpServerIds } = proposal
    const review = await reviewed(call, catalog(ctx, w), {
      kind: "schedule",
      text: [proposal.prompt || "(no prompt: this schedule only notifies)", ...checkSummary(ctx, w, proposal)].join("\n"),
      credentials: namesOf(ctx, w, "credential", [...credentialIds, ...proposal.checkCredentialIds]),
      connectors: namesOf(ctx, w, "mcp_server", mcpServerIds),
      schedule: `${proposal.rrule}, starting ${proposal.dtstart} (${proposal.tzid}), each run in ${MODE_TEXT[proposal.mode]}`,
    })
    const schedule = { ...proposal, fromMode: session.mode, upcoming: nextRuns(proposal) }
    openApproval(ctx, live(call), "schedule_register", { callId: call.callId, schedule, credentialIds, mcpServerIds, reason: args.reason, review })
    return { text: "", paused: true }
  },
)

type CheckKind = ScheduleSpec["checkKind"]
const HTTP_CHECKS: CheckKind[] = ["http", "web_site"]
const ANY_CHECK: CheckKind[] = ["command", "http", "web_site", "data_source"]
const USED_BY: Partial<Record<keyof ScheduleArgs, CheckKind[]>> = {
  check_command: ["command"],
  check_cwd: ["command"],
  check_credentials: ["command"],
  check_timeout_s: ["command", ...HTTP_CHECKS],
  check_config: [...HTTP_CHECKS, "data_source"],
  check_web_site: ["web_site"],
  check_data_source: ["data_source"],
  trigger_after_failures: ANY_CHECK,
  cooldown_min: ANY_CHECK,
  retrigger_policy: ANY_CHECK,
  max_triggers_per_day: ANY_CHECK,
}

const isEmpty = (value: unknown) => value === undefined || value === null || (typeof value === "object" && !Object.keys(value).length)

function changedSchedule(before: Settings<ScheduleSpec>, args: ScheduleArgs, patch: Partial<ScheduleSpec>): Settings<ScheduleSpec> {
  const mode = patch.mode ?? before.mode
  const kind = patch.checkKind ?? before.checkKind
  const unused = (Object.keys(USED_BY) as (keyof ScheduleArgs)[]).filter((field) => !isEmpty(args[field]) && !USED_BY[field]!.includes(kind))
  if (unused.length)
    throw new Error(
      `${hasCheck(kind) ? `A check with check_kind ${kind} doesn't use` : "A schedule without a check doesn't use"} ${unused.join(", ")}. Leave it out.`,
    )
  if (args.check_config === null && USED_BY.check_config!.includes(kind))
    throw new Error(`A check with check_kind ${kind} needs its check_config. Leave it out to keep it, or pass all of its settings.`)
  const switched: Partial<ScheduleSpec> = {}
  if (kind !== before.checkKind) {
    if (kind === "http" && !patch.checkConfig?.url) throw new Error("Pass check_config with the url to request.")
    switched.checkConfig = kind === "web_site" ? { path: "/" } : kind === "data_source" ? {} : null
    if (kind === "data_source") Object.assign(switched, { retriggerPolicy: "cooldown", triggerAfterFailures: 1 })
  }
  return {
    ...before,
    ...(mode === "script" ? { prompt: "" } : {}),
    ...(mode === "execution" ? {} : { credentialIds: [], mcpServerIds: [] }),
    ...switched,
    ...patch,
    ...(kind === "command" ? {} : { checkCredentialIds: [] }),
  }
}

const changeRules = (tool: string) =>
  `The settings mean the same as in ${tool}. One you leave out stays as it is. A list or map replaces the current one entirely, so include the entries to keep.`

const scheduleChanges = undescribed(scheduleArgs.shape)

const REQUEST_SCHEDULE_UPDATE = tool(
  "request_schedule_update",
  `Ask a Workspace Admin to approve a change to an existing schedule, or to turn it on or off. Look at it with schedule_list first. ${changeRules("request_schedule")} null clears a setting that allows it. Changing mode or check_kind drops the settings the new one doesn't use.`,
  z.strictObject({
    schedule: scheduleRef,
    ...z.object(scheduleChanges).partial().shape,
    prompt: scheduleChanges.prompt.min(1, orCleared).nullable().optional(),
    check_command: scheduleChanges.check_command.min(1, orCleared).nullable().optional(),
    check_config: z.strictObject(undescribed(scheduleArgs.shape.check_config.shape)).nullable().optional(),
    check_web_site: scheduleChanges.check_web_site.min(1, orCleared).nullable().optional(),
    check_data_source: scheduleChanges.check_data_source.min(1, orCleared).nullable().optional(),
    enabled: turnedOn.describe("Whether the schedule is turned on."),
    reason,
  }),
  async (args, call) => {
    const { ctx } = call
    const w = getWorkspace(ctx, live(call).workspace_id)!
    const target = scheduleOf(call, args.schedule)
    const before = scheduleSettings(target)
    const wanted = { ...changedSchedule(before, args, scheduleSpecFrom(ctx, w, args)), ...given({ enabled: args.enabled }) }
    return askToChange(call, {
      kind: "schedule_update",
      key: "schedule",
      target,
      reload: () => getSchedule(ctx, target.id),
      before,
      resolve: () => {
        requireAvailable(scheduleFields(ctx, w, wanted))
        if (!onlySwitchesOff(before, wanted)) requireCheckTarget(ctx, w, wanted)
        const after = scheduleSettings(checkSchedule(ctx, w, wanted))
        requireFreeName(ctx, w.id, after.name, target.id)
        return after
      },
      show: (settings) => scheduleFields(ctx, w, settings),
      extra: (after) => ({ upcoming: nextRuns(after) }),
      reason: args.reason,
    })
  },
)

const REQUEST_TOOLS: Tool[] = [
  tool(
    "request_credential",
    "Ask the user to make one more of the workspace's credentials available to this session.",
    z.object({ name: z.string(), reason }),
    (args, call) => {
      const { ctx } = call
      const session = live(call)
      const w = getWorkspace(ctx, session.workspace_id)!
      const [credential] = byName(catalog(ctx, w).credentials, [args.name], "credential")
      const mounted = json<string[]>(session.approved_credential_ids)
      if (mounted.includes(credential!.id)) return fail(`"${args.name}" is already available.`)
      assertNoEnvCollision(ctx, [...mounted, credential!.id])
      openApproval(ctx, session, "add_credential", { callId: call.callId, credentialId: credential!.id, reason: args.reason })
      return { text: "", paused: true }
    },
  ),
  tool(
    "request_mcp_server",
    "Ask the user to connect one more of the workspace's connectors (MCP servers) to this session.",
    z.object({ name: z.string(), reason }),
    (args, call) => {
      const { ctx } = call
      const session = live(call)
      const w = getWorkspace(ctx, session.workspace_id)!
      const [server] = byName(catalog(ctx, w).mcpServers, [args.name], "connector")
      if (json<string[]>(session.approved_mcp_server_ids).includes(server!.id)) return fail(`"${args.name}" is already connected.`)
      openApproval(ctx, session, "add_mcp_server", { callId: call.callId, mcpServerId: server!.id, reason: args.reason })
      return { text: "", paused: true }
    },
  ),
  tool(
    "request_plan_rollback",
    "Ask the user to return this session to Plan mode, for example when the approved plan turns out to be wrong. Execution context is discarded; files already changed stay.",
    z.object({ reason }),
    (args, call) => {
      const busy = subagentsBusy(call.ctx, live(call))
      if (busy) return fail(busy)
      openApproval(call.ctx, live(call), "rollback_to_plan", { callId: call.callId, reason: args.reason })
      return { text: "", paused: true }
    },
  ),
]

const siteRef = z.string().min(1).describe("The app's name or id, as web_list shows it.")

function siteOf(call: Call, ref: string): WebSiteRow {
  const site = findSite(call.ctx, live(call).workspace_id, ref)
  if (!site) throw new Error(`There is no web app named "${ref}" in this workspace. Use web_list to see the apps.`)
  return site
}

const WEB_LIST = tool(
  "web_list",
  `List the web apps hosted from this workspace, with their addresses, settings and whether they are running. "${REVOKED}" stands for a credential that is no longer available.`,
  z.object({ site: siteRef.optional().describe("Show only the app with this name or id.") }),
  (args, call) => {
    const { ctx } = call
    const w = getWorkspace(ctx, live(call).workspace_id)!
    if (args.site) return listed(call, w, siteItem(ctx, w, siteOf(call, args.site)))
    const rows = ctx.db.all<WebSiteRow>("SELECT * FROM workspace_web_sites WHERE workspace_id = ? ORDER BY created, id", w.id)
    return rows.length
      ? listed(
          call,
          w,
          rows.map((row) => siteItem(ctx, w, row)),
        )
      : { text: "This workspace hosts no web apps yet." }
  },
)

const logLines = z.number().int().min(1).max(500).default(100).describe("How many of the latest lines to return (default 100, at most 500).")

const recentOutput = (log: SiteLogs, count: number) =>
  log.lines
    .slice(-count)
    .map((line) => `${line.at.slice(11, 19)} ${line.stream === "err" ? "!" : " "} ${line.text}`)
    .join("\n") || "(no output yet)"

const WEB_LOGS = tool(
  "web_logs",
  "Read the most recent output (stdout and stderr) of a web app.",
  z.object({
    site: siteRef,
    lines: logLines,
  }),
  async (args, call) => {
    const site = siteOf(call, args.site)
    const text = recentOutput(readLog(call.ctx, site.id), args.lines)
    const access = {
      kind: "web_logs" as const,
      ref: site.id,
      confidentiality: webLogsArePrivate(call.ctx, site) ? ("PRIVATE" as const) : ("PUBLIC" as const),
      integrity: "TAINTED" as const,
    }
    return { text: await untrusted(call, access, `the output of web app ${site.name}`, text) }
  },
)

const turnedOff = (call: Call, name: string, requestTool: string) =>
  `${name} is turned off, so it can't be restarted. ${live(call).is_scheduled ? "A Workspace Admin can turn it on in the Console." : `Ask to turn it on with ${requestTool}.`}`

const WEB_RESTART = tool(
  "web_restart",
  "Restart a web app so it picks up code changes. Waits up to 10 seconds for it to accept connections.",
  z.object({ site: siteRef }),
  async (args, call) => {
    const site = siteOf(call, args.site)
    if (!site.enabled) return fail(turnedOff(call, site.name, "request_web_site_update"))
    let status
    try {
      status = await restartSiteProcess(call.ctx, site.workspace_id, site.id, call.signal)
    } catch (error) {
      if (call.signal.aborted) throw error
      return fail(error instanceof ApiError ? error.message : `${site.name} could not be restarted: ${(error as Error).message}`)
    }
    const url = siteUrl(call.ctx, site)
    if (status.state === "running") return { text: `Restarted ${site.name}. It is running at ${url}` }
    if (status.state === "starting")
      return { text: `Restarted ${site.name}. It has not started accepting connections on port ${site.port} yet; check web_logs.` }
    return fail(
      `${site.name} stopped right after starting${status.exitCode !== null ? ` (exit code ${status.exitCode})` : status.signal ? ` (killed by ${status.signal})` : ""}. Read its output with web_logs.`,
    )
  },
)

const internalAccess = (allowed: number) => ({ can_reach_internal_network: !!allowed })

const siteArgs = z.object({
  name: z.string().min(1).max(64).describe("Short name: letters, digits, - and _."),
  subdomain: z.string().min(1).max(63).describe("The first part of the address."),
  command: z.string().min(1).describe("Shell command that starts the app, for example npm start."),
  port: z.number().int().min(1024).max(65535).describe("Port the app listens on."),
  cwd: z.string().describe("Folder inside /workspace to run the command in, for example web."),
  visibility: z.enum(["private", "public"]).describe("private: only workspace members can open it. public: anyone on the internet can."),
  credentials: z.array(z.string()).describe("Names of credentials whose environment variables the app needs."),
})

const REQUEST_WEB_SITE = tool(
  "request_web_site",
  "Ask a Workspace Admin to host a web app from this workspace. The app runs in its own sandbox with /workspace, started by command with the PORT environment variable set, and must listen on that port.",
  siteArgs.extend({
    subdomain: z.string().max(63).optional().describe("The first part of the address. Leave out to pick one automatically."),
    cwd: siteArgs.shape.cwd.default("."),
    credentials: siteArgs.shape.credentials.default([]),
    reason,
  }),
  async (args, call) => {
    const { ctx } = call
    const session = live(call)
    const w = getWorkspace(ctx, session.workspace_id)!
    const available = catalog(ctx, w)
    const spec = {
      name: args.name,
      subdomain: (args.subdomain ?? "").trim().toLowerCase(),
      command: args.command,
      port: args.port,
      cwd: args.cwd || ".",
      visibility: args.visibility,
      credentialIds: byName(available.credentials, args.credentials, "credential").map((row) => row.id),
    }
    checkSite(ctx, w, spec)
    const review = await reviewed(call, available, {
      kind: "web-app",
      text: [
        `name: ${args.name}`,
        `command: ${args.command}`,
        `folder: /workspace/${spec.cwd}`,
        `port: ${args.port}`,
        `who can open it: ${args.visibility === "public" ? "anyone on the internet" : "workspace members"}`,
        ...(w.web_allow_internal_egress ? ["it can reach the internal network"] : []),
      ].join("\n"),
      credentials: args.credentials,
      connectors: [],
    })
    openApproval(ctx, live(call), "web_site_register", { callId: call.callId, site: { ...spec, fromMode: session.mode }, reason: args.reason, review })
    return { text: "", paused: true }
  },
)

const siteChanges = undescribed(siteArgs.shape)

const REQUEST_WEB_SITE_UPDATE = tool(
  "request_web_site_update",
  `Ask a Workspace Admin to approve a change to a web app this workspace hosts, such as its command, address, credentials or who can open it, or to turn it on or off. Look at it with web_list first. ${changeRules("request_web_site")} Code changes need no request: restarting the app in Execution mode picks them up.`,
  z.strictObject({
    site: siteRef,
    ...z.object(siteChanges).partial().shape,
    cwd: siteChanges.cwd.min(1, "Pass . for the top folder.").optional(),
    enabled: turnedOn.describe("Whether the app is turned on."),
    reason,
  }),
  async (args, call) => {
    const { ctx } = call
    const w = getWorkspace(ctx, live(call).workspace_id)!
    const target = siteOf(call, args.site)
    const before = siteSettings(target)
    const wanted = {
      ...before,
      ...given({
        name: args.name,
        subdomain: args.subdomain?.trim().toLowerCase(),
        command: args.command,
        port: args.port,
        cwd: args.cwd,
        visibility: args.visibility,
        credentialIds: args.credentials && byName(catalog(ctx, w).credentials, args.credentials, "credential").map((row) => row.id),
        enabled: args.enabled,
      }),
    }
    return askToChange(call, {
      kind: "web_site_update",
      key: "site",
      target,
      reload: () => getSite(ctx, target.id),
      before,
      resolve: () => {
        requireAvailable(siteFields(ctx, w, wanted))
        return siteSettings({ ...checkSite(ctx, w, wanted, target), enabled: wanted.enabled ? 1 : 0 })
      },
      show: (settings) => siteFields(ctx, w, settings),
      context: internalAccess(w.web_allow_internal_egress),
      reason: args.reason,
    })
  },
)

const serviceRef = z.string().min(1).describe("The service's name or id, as service_list shows it.")

function serviceOf(call: Call, ref: string): ServiceRow {
  const service = findService(call.ctx, live(call).workspace_id, ref)
  if (!service) throw new Error(`There is no service named "${ref}" in this workspace. Use service_list to see the services.`)
  return service
}

const SERVICE_LIST = tool(
  "service_list",
  `List the workspace's container services (databases, caches and the like) with their addresses, settings and state, and its volumes. "${REVOKED}" stands for a credential that is no longer available.`,
  z.object({ service: serviceRef.optional().describe("Show only the service with this name or id.") }),
  (args, call) => {
    const { ctx } = call
    const w = getWorkspace(ctx, live(call).workspace_id)!
    if (args.service) return listed(call, w, serviceItem(ctx, w, serviceOf(call, args.service)))
    const services = ctx.db.all<ServiceRow>("SELECT * FROM workspace_services WHERE workspace_id = ? ORDER BY created, id", w.id)
    const used = new Set(services.flatMap((row) => serviceSettingsOf(ctx, row).mounts.map((mount) => mount.volumeId)))
    const unused = volumeViews(ctx, [w.id]).filter((volume) => !used.has(volume.id))
    if (!services.length && !unused.length) return { text: "This workspace has no services yet." }
    return listed(call, w, {
      services: services.map((row) => serviceItem(ctx, w, row)),
      ...(unused.length ? { unused_volumes: unused.map((volume) => ({ name: volume.name, last_used_by: volume.lastServiceName })) } : {}),
    })
  },
)

const SERVICE_LOGS = tool(
  "service_logs",
  "Read the most recent output (stdout and stderr) of a container service.",
  z.object({ service: serviceRef, lines: logLines }),
  async (args, call) => {
    const service = serviceOf(call, args.service)
    const access = {
      kind: "service_logs" as const,
      ref: service.id,
      confidentiality: serviceLogsArePrivate(call.ctx, service) ? ("PRIVATE" as const) : ("PUBLIC" as const),
      integrity: "TAINTED" as const,
    }
    const text = recentOutput(readProcessLog(call.ctx.runtime.serviceLogs, service.id), args.lines)
    return { text: await untrusted(call, access, `the output of service ${service.name}`, text) }
  },
)

const SERVICE_RESTART = tool(
  "service_restart",
  "Restart a container service, for example after it crashed. Its volumes are kept. Waits up to 15 seconds for it to be ready.",
  z.object({ service: serviceRef }),
  async (args, call) => {
    const { ctx, signal } = call
    const service = serviceOf(call, args.service)
    if (!service.enabled) return fail(turnedOff(call, service.name, "request_service_update"))
    let restarted: ServiceRestart
    try {
      restarted = await restartContainer(ctx, service, signal)
    } catch (error) {
      if (signal.aborted) throw error
      return fail(error instanceof ApiError ? error.message : `${service.name} could not be restarted: ${(error as Error).message}`)
    }
    const { process, lastError } = restarted
    if (lastError === "image_pull_failed") return fail(`${notRestartedText(service.name, process)} Read the reason with service_logs.`)
    const addresses = serviceAddresses({ name: service.name, ports: json(service.ports) }).join(", ")
    if (process?.state === "running") return { text: `Restarted ${service.name}. It is running${addresses ? ` at ${addresses}` : ""}.` }
    if (process?.state === "crash_loop")
      return fail(
        `${service.name} stopped right after starting${process.exitCode !== null ? ` (exit code ${process.exitCode})` : ""}. Read its output with service_logs.`,
      )
    if (process) return { text: `Restarted ${service.name}. It is not ready yet; check service_list or service_logs.` }
    return fail(`${service.name} is not running. Use service_list to see why.`)
  },
)

const serviceArgs = z.object({
  name: z.string().min(1).max(63).describe("Short name: lowercase letters, digits and -. The service's host name becomes <name>.service.hortus."),
  image: z.string().min(1).describe("Image to run, for example postgres:17 or ghcr.io/acme/db:1."),
  ports: z.array(z.number().int().min(1).max(65535)).max(MAX_PORTS).describe("Ports others connect to. Ports left out can't be reached."),
  entrypoint: z.array(z.string()).describe("Replaces the image's entrypoint."),
  command: z.array(z.string()).describe("Replaces the image's command."),
  env_vars: z
    .record(z.string(), z.string())
    .describe("Environment variables that aren't secret. Everyone in the workspace can read them; put real secrets in a credential."),
  credentials: z.array(z.string()).describe("Names of credentials whose environment variables the service needs."),
  registry_credential: z.string().describe("Name of the credential to sign in to a private image registry with."),
  volumes: z
    .array(z.strictObject({ name: z.string().min(1), mount_path: z.string().min(2), read_only: z.boolean().default(false) }))
    .describe("Folders to keep. An existing volume with that name is reused with its data; otherwise a new one is created."),
  healthcheck_cmd: z.string().describe("Shell command run in the container that succeeds once it is ready, for example pg_isready -U postgres."),
  memory_mb: z.number().int().min(MIN_SERVICE_MEMORY_MB).describe("Memory limit in MB."),
  stop_grace_s: z.number().int().min(MIN_STOP_GRACE_S).max(MAX_STOP_GRACE_S).describe(`Seconds it gets to stop cleanly (default ${DEFAULT_STOP_GRACE_S}).`),
})
type ServiceArgs = { [K in keyof z.infer<typeof serviceArgs>]?: z.infer<typeof serviceArgs>[K] | null }

function serviceSpecFrom(ctx: Ctx, w: WorkspaceRow, args: ServiceArgs): Partial<ServiceInput> {
  const idsOf = (names: string[]) => byName(catalog(ctx, w).credentials, names, "credential").map((row) => row.id)
  const argsText = (list: string[] | null | undefined) => (list === undefined ? undefined : quoteArgs(list ?? []))
  return given({
    name: args.name ?? undefined,
    image: args.image ?? undefined,
    ports: args.ports ?? undefined,
    entrypoint: argsText(args.entrypoint),
    command: argsText(args.command),
    env: args.env_vars ? Object.entries(args.env_vars).map(([key, value]) => ({ key, value })) : undefined,
    credentialIds: args.credentials ? idsOf(args.credentials) : undefined,
    registryCredentialId: args.registry_credential ? idsOf([args.registry_credential])[0]! : args.registry_credential === undefined ? undefined : null,
    healthcheck: args.healthcheck_cmd === null ? "" : args.healthcheck_cmd,
    memoryMb: args.memory_mb,
    stopGraceS: args.stop_grace_s ?? undefined,
    mounts: args.volumes?.map((volume) => {
      const volumeId = volumeNamed(ctx, w.id, volume.name)?.id ?? null
      return { volumeId, newName: volumeId ? "" : volume.name, mountPath: volume.mount_path, readOnly: volume.read_only }
    }),
  })
}

const NEW_SERVICE = serviceSpec.parse({ name: "", image: "" })

const REQUEST_SERVICE = tool(
  "request_service",
  "Ask a Workspace Admin to add a container service from an image, such as a database, that keeps running next to the workspace for every session, web app and SSH shell. Data outside volumes is lost when the service restarts.",
  serviceArgs.partial().required({ name: true, image: true }).extend({ reason }),
  async (args, call) => {
    const { ctx } = call
    const session = live(call)
    const w = getWorkspace(ctx, session.workspace_id)!
    const spec = checkService(ctx, w, { ...NEW_SERVICE, ...serviceSpecFrom(ctx, w, args) })
    const { credentials = [], registry_credential, reason: why, ...shown } = args
    const review = await reviewed(call, catalog(ctx, w), {
      kind: "service",
      text: JSON.stringify({ ...shown, ...internalAccess(w.service_allow_internal_egress) }, null, 1),
      credentials: [...credentials, ...(registry_credential ? [registry_credential] : [])],
      connectors: [],
    })
    openApproval(ctx, live(call), "service_register", { callId: call.callId, service: { ...spec, fromMode: session.mode }, reason: why, review })
    return { text: "", paused: true }
  },
)

const serviceChanges = undescribed(serviceArgs.shape)

const REQUEST_SERVICE_UPDATE = tool(
  "request_service_update",
  `Ask a Workspace Admin to approve a change to an existing container service, such as its image, ports, credentials or volumes, or to turn it on or off. Look at it with service_list first. ${changeRules("request_service")} null clears a setting that allows it. A volume left out of volumes is kept with its data but no longer attached.`,
  z.strictObject({
    service: serviceRef,
    ...z.object(serviceChanges).partial().shape,
    entrypoint: serviceChanges.entrypoint.min(1, orCleared).nullable().optional(),
    command: serviceChanges.command.min(1, orCleared).nullable().optional(),
    registry_credential: serviceChanges.registry_credential.min(1, orCleared).nullable().optional(),
    healthcheck_cmd: serviceChanges.healthcheck_cmd.min(1, orCleared).nullable().optional(),
    memory_mb: serviceChanges.memory_mb.nullable().optional(),
    enabled: turnedOn.describe("Whether the service is turned on."),
    reason,
  }),
  async (args, call) => {
    const { ctx } = call
    const w = getWorkspace(ctx, live(call).workspace_id)!
    const target = serviceOf(call, args.service)
    const before = serviceSettingsOf(ctx, target)
    const wanted = { ...before, ...serviceSpecFrom(ctx, w, args), ...given({ enabled: args.enabled }) }
    return askToChange(call, {
      kind: "service_update",
      key: "service",
      target,
      reload: () => getService(ctx, target.id),
      before,
      resolve: () => {
        requireAvailable(serviceFields(ctx, w, wanted))
        return { ...checkServiceChange(ctx, w, target, wanted), enabled: wanted.enabled }
      },
      show: (settings) => serviceFields(ctx, w, settings),
      context: internalAccess(w.service_allow_internal_egress),
      reason: args.reason,
    })
  },
)

const PERSONAL_SKILL_READ = tool(
  "personal_skill_read",
  'Load one of the personal skills listed in <available-skills> with source="personal", by its name.',
  z.object({ name: z.string().min(1).max(80).describe('Exact name of a skill from <available-skills> with source="personal".') }),
  (args, call) => {
    const { ctx } = call
    const session = live(call)
    const w = getWorkspace(ctx, session.workspace_id)
    const actor = w && activeActor(ctx, session, w)
    const name = args.name.trim().replace(/^personal:/, "")
    const row = actor && ctx.db.get<UserSkillRow>("SELECT * FROM user_skills WHERE user_id = ? AND name = ? AND disable_model_invocation = 0", actor, name)
    if (!row) return fail(`There is no personal skill called "${name}" that you can load. Use a name from <available-skills> marked source="personal".`)
    return { text: `${wrap("personal-skill", { name: row.name }, row.body_md)}` }
  },
)

function webTools(ctx: Ctx, session: SessionRow): Tool[] {
  if (!ctx.config.web.base_domain) return []
  return [
    WEB_LIST,
    WEB_LOGS,
    ...(session.mode === "execution" ? [WEB_RESTART] : []),
    ...(session.is_scheduled ? [] : [REQUEST_WEB_SITE, REQUEST_WEB_SITE_UPDATE]),
  ]
}

function serviceTools(ctx: Ctx, session: SessionRow): Tool[] {
  if (!ctx.config.services.enabled) return []
  return [
    SERVICE_LIST,
    SERVICE_LOGS,
    ...(session.mode === "execution" ? [SERVICE_RESTART] : []),
    ...(session.is_scheduled ? [] : [REQUEST_SERVICE, REQUEST_SERVICE_UPDATE]),
  ]
}

export function builtinTools(ctx: Ctx, session: SessionRow, snapshot: ContextSnapshot | null = null): Tool[] {
  const schedule = [SCHEDULE_LIST, SCHEDULE_LOGS, ...(session.is_scheduled ? [] : [REQUEST_SCHEDULE, REQUEST_SCHEDULE_UPDATE])]
  const personal = !session.is_scheduled && snapshot?.skills.some((skill) => skill.source === "personal") ? [PERSONAL_SKILL_READ] : []
  if (session.mode === "plan") {
    const web = cleanIntent(ctx, session) ? WEB_TOOLS : WEB_TOOLS.filter((tool) => tool.name !== "web_search")
    return [...READ_TOOLS, ...personal, ...DATA_SOURCE_TOOLS, ...web, SUBMIT_PLAN, ...schedule, ...webTools(ctx, session), ...serviceTools(ctx, session)]
  }
  return [
    ...READ_TOOLS,
    ...personal,
    ...WRITE_TOOLS,
    ...WEB_TOOLS,
    ...BROWSER_TOOLS,
    ...(session.is_scheduled ? [] : REQUEST_TOOLS),
    ...schedule,
    ...webTools(ctx, session),
    ...serviceTools(ctx, session),
  ]
}
