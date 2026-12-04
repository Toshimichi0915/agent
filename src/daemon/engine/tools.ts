import { basename } from "node:path"
import { z } from "zod"
import { capText, type ExecMethods, type PageSnapshot } from "../../shared/exec.ts"
import type { Ctx } from "../context.ts"
import { recordAccess, type Access } from "../core/access.ts"
import { getWorkspace, isWorkspaceAdmin, usable } from "../core/acl.ts"
import { dofList, dofRead, dofReadAttachment, dofSearch } from "../core/broker.ts"
import { deterministicPi, piFlagged, piWarning } from "../core/pi.ts"
import { envCollision } from "../core/resources.ts"
import { appendEvent, getSession } from "../core/sessions.ts"
import type { UploadRow } from "../core/uploads.ts"
import { json } from "../db/index.ts"
import type { CredentialRow, McpServerRow, SessionRow, WorkspaceRow } from "../db/rows.ts"
import type { ApprovalReview } from "../../shared/model.ts"
import { webErrorText } from "../../shared/wording.ts"
import { spend } from "../core/usage.ts"
import { openApproval } from "./approvals.ts"
import { cleanIntent, prescan, type Subject } from "./classifier.ts"
import { MAX_PLAN_BYTES } from "./mounts.ts"
import { checkSchedule, nextRuns } from "./schedules.ts"
import { SecretSyncFailed } from "./vms.ts"
import { scrubberOf } from "./scrub.ts"
import { webFetch, webSearch } from "./web.ts"
import { ApiError } from "../errors.ts"
import type { WebSiteRow } from "../db/rows.ts"
import { webVmOf, readLog, restartSiteProcess } from "../web/sandbox.ts"
import { siteUrl } from "../web/auth.ts"
import { checkSite, credentialNames, findSite, logsArePrivate, siteView } from "../web/sites.ts"

export type ToolResult = { text: string; isError?: boolean; refused?: boolean; invalid?: boolean; image?: { mimeType: string; data: Buffer }; paused?: boolean; public?: boolean }
export type Call = {
  ctx: Ctx
  sessionId: string
  callId: string
  signal: AbortSignal
  guest<M extends keyof ExecMethods>(method: M, params: ExecMethods[M]["params"]): Promise<ExecMethods[M]["result"]>
}
export type Tool = { name: string; description: string; inputSchema: Record<string, unknown>; invalid?(args: unknown): string | null; run(args: unknown, call: Call): Promise<ToolResult> }

const GREP_LINE_CHARS = 500
const PAGE_TEXT_CAP = 40 * 1024
const PAGE_ELEMENTS_CAP = 16 * 1024
const PAGE_LABEL_CHARS = 80

export const PLAN_SECTIONS = ["Summary", "Actions", "Declassified Facts", "Requested Credentials & MCP Servers"]

const fail = (text: string): ToolResult => ({ text, isError: true })
const live = (call: Call) => getSession(call.ctx, call.sessionId)!

function tool<S extends z.ZodType>(name: string, description: string, schema: S, run: (args: z.infer<S>, call: Call) => Promise<ToolResult> | ToolResult): Tool {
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

export async function untrusted(call: Call, access: Omit<Access, "piFlagged">, source: string, text: string, omittedBytes = 0): Promise<string> {
  const session = live(call)
  const shown = capText(scrubberOf(call.ctx, session.id).scrub(text), omittedBytes)
  const flagged = await piFlagged(call.ctx, { workspaceId: session.workspace_id, sessionId: session.id, source, text: shown, integrity: access.integrity, signal: call.signal })
  recordAccess(call.ctx, session.id, { ...access, piFlagged: flagged })
  return flagged ? `${piWarning(source)}\n${shown}` : shown
}

function excerpt(line: string, at: number): string {
  const start = line.length <= GREP_LINE_CHARS ? 0 : Math.max(0, Math.min(at - GREP_LINE_CHARS / 5, line.length - GREP_LINE_CHARS))
  const end = start + GREP_LINE_CHARS
  return `${start > 0 ? "…" : ""}${line.slice(start, end)}${end < line.length ? "…" : ""}`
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
  const warnings = deterministicPi(text) ? [piWarning("a workspace file")] : []
  for (const path of new Set(uploads)) {
    const stored = basename(path)
    const row = call.ctx.db.get<UploadRow>("SELECT * FROM workspace_uploads WHERE workspace_id = ? AND stored_name = ?", session.workspace_id, stored)
    recordAccess(call.ctx, session.id, { kind: "upload", ref: row?.id ?? stored, confidentiality: "PUBLIC", integrity: "TAINTED", piFlagged: !!row?.pi_flagged })
    if (row?.pi_flagged) warnings.push(piWarning(`/uploads/${stored}`))
  }
  return [...warnings, text].join("\n")
}

async function guest<M extends keyof ExecMethods>(call: Call, method: M, params: ExecMethods[M]["params"]): Promise<ExecMethods[M]["result"]> {
  const session = live(call)
  if (session.mode === "plan" && !session.workspace_read) call.ctx.db.tx(() => call.ctx.db.run("UPDATE sessions SET workspace_read = 1 WHERE id = ?", session.id))
  return call.guest(method, params)
}

const path = z.string().describe("Absolute path, or a path relative to /workspace.")

const READ_TOOLS: Tool[] = [
  tool(
    "Read",
    "Read a text file. Lines are returned with their line numbers.",
    z.object({ path, offset: z.number().int().min(1).optional().describe("First line to return (1-based)."), limit: z.number().int().min(1).optional().describe("Maximum number of lines (default 2000).") }),
    async (args, call) => {
      const result = await guest(call, "read", args)
      const shown = result.content.split("\n").length
      const note = result.totalLines > shown ? `\n[${result.totalLines} lines in total; use offset and limit to read more]` : ""
      return { text: workspaceText(call, (result.content || "(empty file)") + note, result.uploads) }
    },
  ),
  tool("LS", "List a directory.", z.object({ path: path.optional() }), async (args, call) => {
    const result = await guest(call, "ls", args)
    const lines = result.entries.map((entry) => (entry.type === "dir" ? `${entry.name}/` : entry.type === "file" ? `${entry.name} (${entry.size} bytes)` : `${entry.name} (${entry.type})`))
    if (result.truncated) lines.push("[more entries not shown]")
    return { text: workspaceText(call, lines.join("\n") || "(empty directory)", result.uploads) }
  }),
  tool(
    "Glob",
    "Find files by glob pattern (for example **/*.ts), newest first.",
    z.object({ pattern: z.string(), path: path.optional().describe("Directory to search in (default /workspace).") }),
    async (args, call) => {
      const result = await guest(call, "glob", args)
      return { text: workspaceText(call, [...result.paths, ...(result.truncated ? ["[more matches not shown; narrow the path or the pattern]"] : [])].join("\n") || "No files matched.", result.uploads) }
    },
  ),
  tool(
    "Grep",
    "Search file contents with a regular expression.",
    z.object({
      pattern: z.string(),
      path: path.optional().describe("File or directory to search in (default /workspace)."),
      glob: z.string().optional().describe("Only search files matching this glob."),
      ignore_case: z.boolean().optional(),
      max_results: z.number().int().min(1).max(2000).optional(),
    }),
    async (args, call) => {
      const result = await guest(call, "grep", { pattern: args.pattern, path: args.path, glob: args.glob, ignoreCase: args.ignore_case, maxResults: args.max_results })
      const scrubber = scrubberOf(call.ctx, call.sessionId)
      const lines = result.matches.map((match) => `${match.path}:${match.line}: ${excerpt(scrubber.scrub(match.text), scrubber.scrub(match.text.slice(0, match.at)).length)}`)
      return { text: workspaceText(call, [...lines, ...(result.truncated ? ["[more matches not shown; narrow the path or the pattern]"] : [])].join("\n") || "No matches.", result.uploads) }
    },
  ),
  tool(
    "Bash",
    "Run a shell command in /workspace and return its combined output.",
    z.object({ command: z.string(), timeout_ms: z.number().int().min(1000).optional().describe("Default 120000.") }),
    async (args, call) => {
      const result = await guest(call, "bash", { command: args.command, timeoutMs: args.timeout_ms })
      const status = result.timedOut ? "[timed out]" : result.signal ? `[killed by ${result.signal}]` : `[exit code ${result.exitCode}]`
      return { text: workspaceText(call, `${capText(scrubberOf(call.ctx, call.sessionId).scrub(result.output), result.omittedBytes)}\n${status}`.trimStart(), []), isError: result.exitCode !== 0 }
    },
  ),
]

const WRITE_TOOLS: Tool[] = [
  tool("Write", "Create or overwrite a file inside /workspace.", z.object({ path, content: z.string() }), async (args, call) => {
    const result = await guest(call, "write", args)
    return { text: `Wrote ${result.bytes} bytes to ${args.path}.` }
  }),
  tool(
    "Edit",
    "Replace text in a file inside /workspace. old_text must match exactly once unless replace_all is set.",
    z.object({ path, old_text: z.string(), new_text: z.string(), replace_all: z.boolean().optional() }),
    async (args, call) => {
      const result = await guest(call, "edit", { path: args.path, oldText: args.old_text, newText: args.new_text, replaceAll: args.replace_all })
      return { text: `Replaced ${result.replacements} occurrence${result.replacements === 1 ? "" : "s"} in ${args.path}.` }
    },
  ),
]

const DOF_TOOLS: Tool[] = [
  tool("dof_list", "List the data sources available in this workspace.", z.object({}), (_args, call) => dofList(call.ctx, call.sessionId)),
  tool(
    "dof_search",
    "Full-text search across data sources. Returns document ids with snippets.",
    z.object({
      q: z.string().max(1000).describe("Words to look for; at most 16 different words are used."),
      dof_id: z.string().optional().describe("Limit the search to one data source (id or name)."),
      since: z.string().optional().describe("ISO date: only documents at or after it."),
      until: z.string().optional().describe("ISO date: only documents at or before it."),
      limit: z.number().int().min(1).max(50).optional(),
    }),
    (args, call) => dofSearch(call.ctx, call.sessionId, { q: args.q, dofId: args.dof_id, since: args.since, until: args.until, limit: args.limit }),
  ),
  tool(
    "dof_read",
    "Read one document from a data source.",
    z.object({ dof_id: z.string(), doc_id: z.string(), start_line: z.number().int().min(1).optional(), end_line: z.number().int().min(1).optional() }),
    (args, call) => dofRead(call.ctx, call.sessionId, { dofId: args.dof_id, docId: args.doc_id, startLine: args.start_line, endLine: args.end_line }),
  ),
  tool(
    "dof_read_attachment",
    "Read an attachment of a document. Images are shown to you; other binary files return metadata only.",
    z.object({ dof_id: z.string(), doc_id: z.string(), attachment_id: z.string() }),
    (args, call) => dofReadAttachment(call.ctx, call.sessionId, { dofId: args.dof_id, docId: args.doc_id, attachmentId: args.attachment_id }),
  ),
]

const webAddress = z
  .url({ protocol: /^https?$/, error: "Give a full address that starts with http:// or https://." })
  .refine((url) => !URL.parse(url)?.username && !URL.parse(url)?.password, "Addresses with a user name or password in them can't be fetched.")

const WEB_TOOLS: Tool[] = [
  tool("web_search", "Search the public web.", z.object({ query: z.string().min(1) }), async (args, call) => {
    const text = await webSearch(call.ctx, args.query, call.signal)
    return { text: await untrusted(call, { kind: "web", ref: "web_search", confidentiality: "PUBLIC", integrity: "TAINTED" }, "web search results", text) }
  }),
  tool("web_fetch", "Fetch a web page or text document and return its readable text.", z.object({ url: webAddress }), async (args, call) => {
    const session = live(call)
    const text = await webFetch(call.ctx, session.mode === "plan" ? { allow: "none" } : { allow: "workspace", workspaceId: session.workspace_id }, args.url, call.signal)
    const host = new URL(args.url).hostname
    return { text: await untrusted(call, { kind: "web", ref: host, confidentiality: "PUBLIC", integrity: "TAINTED" }, host, text) }
  }),
]

const selector = z.string().describe("A CSS selector, or text=… to match visible text.")

function browserTool<S extends z.ZodType>(name: string, description: string, schema: S, action: (args: z.infer<S>) => ExecMethods["browser"]["params"]): Tool {
  return tool(name, description, schema, async (args, call) => {
    const page = (host: string, text: string, omittedBytes?: number) =>
      untrusted(call, { kind: "browser", ref: host, confidentiality: "PUBLIC", integrity: "TAINTED" }, host === "browser" ? "the browser" : `the web page at ${host}`, text, omittedBytes)
    try {
      const result = await call.guest("browser", action(args))
      const host = URL.canParse(result.url) ? new URL(result.url).hostname || "browser" : "browser"
      const text = result.page ? renderSnapshot(scrubberOf(call.ctx, call.sessionId).scrub(result.page), result.url) : result.text
      return { text: await page(host, text, result.omittedBytes), image: result.png ? { mimeType: "image/png", data: Buffer.from(result.png, "base64") } : undefined }
    } catch (error) {
      if (call.signal.aborted || error instanceof SecretSyncFailed) throw error
      return { text: await page("browser", (error as Error).message || "The browser action failed."), isError: true }
    }
  })
}

const BROWSER_TOOLS: Tool[] = [
  browserTool("browser_navigate", "Open a URL in the browser.", z.object({ url: z.url() }), (args) => ({ action: "navigate", url: args.url })),
  browserTool("browser_click", "Click an element on the current page.", z.object({ selector }), (args) => ({ action: "click", selector: args.selector })),
  browserTool("browser_type", "Type text into an input on the current page.", z.object({ selector, text: z.string(), submit: z.boolean().optional().describe("Press Enter afterwards.") }), (args) => ({
    action: "type",
    ...args,
  })),
  browserTool("browser_eval", "Evaluate a JavaScript expression in the current page and return its JSON result.", z.object({ expression: z.string() }), (args) => ({ action: "eval", expression: args.expression })),
  browserTool("browser_snapshot", "Return the readable text and interactive elements of the current page.", z.object({}), () => ({ action: "snapshot" })),
  browserTool("browser_screenshot", "Take a screenshot of the current page.", z.object({ full_page: z.boolean().optional() }), (args) => ({ action: "screenshot", fullPage: args.full_page })),
]

export type Catalog = { credentials: CredentialRow[]; mcpServers: McpServerRow[] }

export function catalog(ctx: Ctx, w: WorkspaceRow): Catalog {
  const enabled = <T extends { id: string }>(kind: "credential" | "mcp_server", table: string) =>
    ctx.db
      .all<T>(`SELECT r.* FROM workspace_resources wr JOIN ${table} r ON r.id = wr.resource_id WHERE wr.workspace_id = ? AND wr.resource_kind = ? ORDER BY r.name`, w.id, kind)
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

const reason = z.string().min(1).max(2000).describe("Why this is needed. Shown to the person who approves.")

async function reviewed(call: Call, available: Catalog, subject: Subject): Promise<ApprovalReview> {
  const { ctx } = call
  const { cost, ...review } = await prescan(ctx, live(call), available, subject, call.signal)
  spend(ctx, live(call), cost)
  ctx.db.tx(() => appendEvent(ctx, live(call), "classifier_decision", { callId: call.callId, gate: "B", warnings: review.warnings.length }, cost))
  return review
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

const maySchedule = (ctx: Ctx, session: SessionRow, w: WorkspaceRow) => !session.is_scheduled && !!session.current_actor_user_id && isWorkspaceAdmin(ctx, session.current_actor_user_id, w)

const REQUEST_SCHEDULE = tool(
  "request_schedule",
  "Ask a Workspace Admin to approve a recurring task. Every run starts a fresh session that knows only the prompt, so the prompt must be self-contained.",
  z.object({
    name: z.string().min(1).max(64),
    prompt: z.string().min(1).describe("What each run should do."),
    mode: z.enum(["plan", "execution"]).describe("plan: each run plans, then waits for a person to approve before acting. execution: each run acts right away with the credentials and connectors listed here."),
    credentials: z.array(z.string()).default([]).describe("Names of credentials each run needs (execution mode only)."),
    mcp_servers: z.array(z.string()).default([]).describe("Names of connectors each run needs (execution mode only)."),
    rrule: z.string().max(1000).describe("RFC 5545 recurrence rule, for example FREQ=WEEKLY;BYDAY=MO;BYHOUR=9;BYMINUTE=0. At most once every 5 minutes."),
    dtstart: z.string().describe("First occurrence as a local date and time, for example 2026-01-05T09:00:00."),
    tzid: z.string().describe("IANA time zone of dtstart, for example Europe/Berlin."),
    max_runtime_min: z.number().int().min(1).max(1440).default(30).describe("Time limit of one run in minutes."),
  }),
  async (args, call) => {
    const { ctx } = call
    const session = live(call)
    const w = getWorkspace(ctx, session.workspace_id)!
    if (!maySchedule(ctx, session, w)) return fail("Only a Workspace Admin can ask for a schedule.")
    const available = catalog(ctx, w)
    const credentialIds = byName(available.credentials, args.credentials, "credential").map((row) => row.id)
    const mcpServerIds = byName(available.mcpServers, args.mcp_servers, "connector").map((row) => row.id)
    const asked = { name: args.name, prompt: args.prompt, mode: args.mode, rrule: args.rrule, dtstart: args.dtstart, tzid: args.tzid, maxRuntimeMin: args.max_runtime_min }
    const proposal = { ...asked, rrule: checkSchedule(ctx, w, { ...asked, credentialIds, mcpServerIds, enabled: true }).rrule }
    const review = await reviewed(call, available, {
      kind: "schedule",
      text: args.prompt,
      credentials: args.credentials,
      connectors: args.mcp_servers,
      schedule: `${args.rrule}, starting ${args.dtstart} (${args.tzid}), each run in ${args.mode} mode`,
    })
    openApproval(ctx, live(call), "schedule_register", { callId: call.callId, schedule: { ...proposal, fromMode: session.mode, upcoming: nextRuns(proposal) }, credentialIds, mcpServerIds, review })
    return { text: "", paused: true }
  },
)

const REQUEST_TOOLS: Tool[] = [
  tool("request_credential", "Ask the user to make one more of the workspace's credentials available to this session.", z.object({ name: z.string(), reason }), (args, call) => {
    const { ctx } = call
    const session = live(call)
    const w = getWorkspace(ctx, session.workspace_id)!
    const [credential] = byName(catalog(ctx, w).credentials, [args.name], "credential")
    const mounted = json<string[]>(session.approved_credential_ids)
    if (mounted.includes(credential!.id)) return fail(`"${args.name}" is already available.`)
    assertNoEnvCollision(ctx, [...mounted, credential!.id])
    openApproval(ctx, session, "add_credential", { callId: call.callId, credentialId: credential!.id, reason: args.reason })
    return { text: "", paused: true }
  }),
  tool("request_mcp_server", "Ask the user to connect one more of the workspace's connectors (MCP servers) to this session.", z.object({ name: z.string(), reason }), (args, call) => {
    const { ctx } = call
    const session = live(call)
    const w = getWorkspace(ctx, session.workspace_id)!
    const [server] = byName(catalog(ctx, w).mcpServers, [args.name], "connector")
    if (json<string[]>(session.approved_mcp_server_ids).includes(server!.id)) return fail(`"${args.name}" is already connected.`)
    openApproval(ctx, session, "add_mcp_server", { callId: call.callId, mcpServerId: server!.id, reason: args.reason })
    return { text: "", paused: true }
  }),
  tool(
    "request_plan_rollback",
    "Ask the user to return this session to Plan mode, for example when the approved plan turns out to be wrong. Execution context is discarded; files already changed stay.",
    z.object({ reason }),
    (args, call) => {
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

const STATE_TEXT: Record<string, string> = {
  starting: "starting",
  running: "running",
  exited: "stopped unexpectedly and will be restarted",
  restarting: "stopped unexpectedly and will be restarted",
  crash_loop: "keeps crashing and was not restarted again",
}

const WEB_LIST = tool("web_list", "List the web apps hosted from this workspace, with their addresses and whether they are running.", z.object({}), (_args, call) => {
  const { ctx } = call
  const w = getWorkspace(ctx, live(call).workspace_id)!
  const rows = ctx.db.all<WebSiteRow>("SELECT * FROM workspace_web_sites WHERE workspace_id = ? ORDER BY created, id", w.id)
  const sandbox = webVmOf(ctx, w.id)
  const lines = rows.map((row) => {
    const view = siteView(ctx, row)
    const state = !row.enabled ? "turned off" : view.process ? STATE_TEXT[view.process.state] : sandbox?.status === "starting" ? "starting" : "not running"
    const credentials = credentialNames(ctx, w, row)
    return [
      `- ${row.name} (id ${row.id}): ${state}${row.last_error ? `. ${webErrorText(row.last_error)}` : ""}`,
      `  address: ${view.url} (${row.visibility === "public" ? "anyone on the internet can open it" : "only workspace members can open it"})`,
      `  command: ${row.command}`,
      `  folder: /workspace/${row.cwd === "." ? "" : row.cwd}, port ${row.port}`,
      ...(credentials.length ? [`  credentials: ${credentials.join(", ")}`] : []),
    ].join("\n")
  })
  const status = sandbox?.status ?? "stopped"
  return { text: `${lines.join("\n") || "This workspace hosts no web apps yet."}\n\nWeb sandbox: ${status}${status === "stopped" && sandbox?.error ? `. ${webErrorText(sandbox.error)}` : ""}` }
})

const WEB_LOGS = tool(
  "web_logs",
  "Read the most recent output (stdout and stderr) of a web app.",
  z.object({ site: siteRef, lines: z.number().int().min(1).max(500).default(100).describe("How many of the latest lines to return (default 100, at most 500).") }),
  async (args, call) => {
    const site = siteOf(call, args.site)
    const lines = readLog(call.ctx, site.id).lines.slice(-args.lines)
    const text = lines.map((line) => `${line.at.slice(11, 19)} ${line.stream === "err" ? "!" : " "} ${line.text}`).join("\n") || "(no output yet)"
    const access = { kind: "web_logs" as const, ref: site.id, confidentiality: logsArePrivate(call.ctx, site) ? ("PRIVATE" as const) : ("PUBLIC" as const), integrity: "TAINTED" as const }
    return { text: await untrusted(call, access, `the output of web app ${site.name}`, text) }
  },
)

const WEB_RESTART = tool("web_restart", "Restart a web app so it picks up code changes. Waits up to 10 seconds for it to accept connections.", z.object({ site: siteRef }), async (args, call) => {
  const site = siteOf(call, args.site)
  if (!site.enabled) return fail(`${site.name} is turned off. A Workspace Admin can turn it on in the Console.`)
  let status
  try {
    status = await restartSiteProcess(call.ctx, site.workspace_id, site.id, call.signal)
  } catch (error) {
    if (call.signal.aborted) throw error
    return fail(error instanceof ApiError ? error.message : `${site.name} could not be restarted: ${(error as Error).message}`)
  }
  const url = siteUrl(call.ctx, site)
  if (status.state === "running") return { text: `Restarted ${site.name}. It is running at ${url}` }
  if (status.state === "starting") return { text: `Restarted ${site.name}. It has not started accepting connections on port ${site.port} yet; check web_logs.` }
  return fail(`${site.name} stopped right after starting${status.exitCode !== null ? ` (exit code ${status.exitCode})` : status.signal ? ` (killed by ${status.signal})` : ""}. Read its output with web_logs.`)
})

const REQUEST_WEB_SITE = tool(
  "request_web_site",
  "Ask a Workspace Admin to host a web app from this workspace. The app runs in its own sandbox with /workspace, started by command with the PORT environment variable set, and must listen on that port.",
  z.object({
    name: z.string().min(1).max(64).describe("Short name: letters, digits, - and _."),
    subdomain: z.string().max(63).optional().describe("The first part of the address. Leave out to pick one automatically."),
    command: z.string().min(1).describe("Shell command that starts the app, for example npm start."),
    port: z.number().int().min(1024).max(65535).describe("Port the app listens on."),
    cwd: z.string().default(".").describe("Folder inside /workspace to run the command in, for example web."),
    visibility: z.enum(["private", "public"]).describe("private: only workspace members can open it. public: anyone on the internet can."),
    credentials: z.array(z.string()).default([]).describe("Names of credentials whose environment variables the app needs."),
    reason,
  }),
  async (args, call) => {
    const { ctx } = call
    const session = live(call)
    const w = getWorkspace(ctx, session.workspace_id)!
    const available = catalog(ctx, w)
    const credentialIds = byName(available.credentials, args.credentials, "credential").map((row) => row.id)
    const spec = { name: args.name, subdomain: (args.subdomain ?? "").trim().toLowerCase(), command: args.command, port: args.port, cwd: args.cwd, visibility: args.visibility, credentialIds }
    try {
      checkSite(ctx, w, spec)
    } catch (error) {
      if (error instanceof ApiError) return fail(error.message)
      throw error
    }
    const review = await reviewed(call, available, {
      kind: "web-app",
      text: [
        `name: ${args.name}`,
        `command: ${args.command}`,
        `folder: /workspace/${args.cwd}`,
        `port: ${args.port}`,
        `who can open it: ${args.visibility === "public" ? "anyone on the internet" : "workspace members"}`,
      ].join("\n"),
      credentials: args.credentials,
      connectors: [],
    })
    openApproval(ctx, live(call), "web_site_register", { callId: call.callId, site: { ...spec, fromMode: session.mode }, reason: args.reason, review })
    return { text: "", paused: true }
  },
)

function webTools(ctx: Ctx, session: SessionRow): Tool[] {
  if (!ctx.config.web.base_domain) return []
  return [WEB_LIST, WEB_LOGS, ...(session.mode === "execution" ? [WEB_RESTART] : []), ...(session.is_scheduled ? [] : [REQUEST_WEB_SITE])]
}

export function builtinTools(ctx: Ctx, session: SessionRow, w: WorkspaceRow): Tool[] {
  const schedule = maySchedule(ctx, session, w) ? [REQUEST_SCHEDULE] : []
  if (session.mode === "plan") {
    const web = cleanIntent(ctx, session) ? WEB_TOOLS : WEB_TOOLS.filter((tool) => tool.name !== "web_search")
    return [...READ_TOOLS, ...DOF_TOOLS, ...web, SUBMIT_PLAN, ...schedule, ...webTools(ctx, session)]
  }
  return [...READ_TOOLS, ...WRITE_TOOLS, ...WEB_TOOLS, ...BROWSER_TOOLS, ...(session.is_scheduled ? [] : REQUEST_TOOLS), ...schedule, ...webTools(ctx, session)]
}
