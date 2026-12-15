import { readFileSync } from "node:fs"
import { join } from "node:path"

import { capText, looksBinary, PAGE_BYTES, pageLines, prettyJson } from "../../shared/exec.ts"
import type { Integrity } from "../../shared/model.ts"
import type { Ctx } from "../context.ts"
import type { SessionRow, WorkspaceRow } from "../db/rows.ts"
import { scrubberOf } from "../engine/scrub.ts"
import { ApiError, invalid } from "../errors.ts"
import { recordAccess, sessionAuthorized } from "./access.ts"
import { usable } from "./acl.ts"
import { attachmentsOf, getDataSource, getDocument, searchDocuments, type DataSourceRow, type SearchQuery } from "./data-sources.ts"
import { piFlagged, piWarning } from "./pi.ts"
import { getSession, isTerminal } from "./sessions.ts"

export type BrokerImage = { mimeType: string; data: Buffer }
export type BrokerResult = { text: string; image?: BrokerImage; public?: boolean }

const TEXT_MIME = /^(text\/|application\/(json|xml|yaml|x-yaml|javascript|x-ndjson|toml|sql)\b|application\/[^\s;]+\+json\b)/i

const denied = (message: string) => new ApiError(403, "broker_denied", message)

function open(ctx: Ctx, sessionId: string): { session: SessionRow; w: WorkspaceRow; dataSources: DataSourceRow[] } {
  const session = getSession(ctx, sessionId)
  if (!session || isTerminal(session.status)) throw denied("This session is no longer active.")
  if (session.mode !== "plan") throw denied("Data sources can only be read in Plan mode.")
  const w = sessionAuthorized(ctx, session)
  if (!w) throw denied("Nobody with access to this workspace is driving this session any more.")
  const dataSources = ctx.db
    .all<{ resource_id: string }>(
      "SELECT resource_id FROM workspace_resources WHERE workspace_id = ? AND resource_kind = 'data_source' ORDER BY resource_id",
      w.id,
    )
    .filter((link) => usable(ctx, w, "data_source", link.resource_id))
    .map((link) => getDataSource(ctx, link.resource_id)!)
  return { session, w, dataSources }
}

function pick(dataSources: DataSourceRow[], dataSourceId: string): DataSourceRow {
  const dataSource = dataSources.find((d) => d.id === dataSourceId || d.name === dataSourceId)
  if (!dataSource) throw denied(`Data source "${dataSourceId}" is not available in this workspace. Call data_source_list to see what is.`)
  return dataSource
}

type Scanned = { dataSourceId: string; integrity: Integrity; text: string; flagged: boolean }

const strictest = (dataSource: DataSourceRow, integrity: Integrity): Integrity => (dataSource.integrity === "TAINTED" ? "TAINTED" : integrity)

async function scan(ctx: Ctx, session: SessionRow, dataSource: DataSourceRow, content: Integrity, text: string): Promise<Scanned> {
  const integrity = strictest(dataSource, content)
  const flagged = await piFlagged(ctx, {
    workspaceId: session.workspace_id,
    sessionId: session.id,
    source: `data source ${dataSource.name}`,
    text,
    integrity,
    signal: ctx.runtime.turns.get(session.id)?.abort.signal,
  })
  return { dataSourceId: dataSource.id, integrity, text, flagged }
}

function release(ctx: Ctx, sessionId: string, dataSource: DataSourceRow, scanned: Scanned): boolean {
  const integrity = strictest(dataSource, scanned.integrity)
  const flagged = scanned.flagged || integrity !== scanned.integrity
  recordAccess(ctx, sessionId, { kind: "data_source", ref: dataSource.id, confidentiality: dataSource.confidentiality, integrity, piFlagged: flagged })
  return flagged
}

const warning = (dataSource: DataSourceRow) => piWarning(`data source ${dataSource.name}`)

async function guarded(ctx: Ctx, session: SessionRow, dataSource: DataSourceRow, content: Integrity, text: string): Promise<{ text: string; public: boolean }> {
  const scanned = await scan(ctx, session, dataSource, content, capText(scrubberOf(ctx, session.id).scrub(text)))
  const current = open(ctx, session.id).dataSources.find((d) => d.id === dataSource.id)
  if (!current) throw denied(`Data source "${dataSource.name}" is no longer available in this workspace.`)
  return {
    text: release(ctx, session.id, current, scanned) ? `${warning(current)}\n${scanned.text}` : scanned.text,
    public: current.confidentiality === "PUBLIC",
  }
}

export function dataSourceList(ctx: Ctx, sessionId: string): BrokerResult {
  const { dataSources } = open(ctx, sessionId)
  const list = dataSources.map((dataSource) => ({
    data_source_id: dataSource.id,
    name: dataSource.name,
    kind: dataSource.kind,
    confidentiality: dataSource.confidentiality,
    integrity: dataSource.integrity,
    documents: ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM data_source_documents WHERE data_source_id = ?", dataSource.id)!.n,
    last_sync: dataSource.last_sync,
  }))
  return { text: JSON.stringify(list, null, 2) }
}

export async function dataSourceSearch(ctx: Ctx, sessionId: string, args: SearchQuery & { dataSourceId?: string }): Promise<BrokerResult> {
  const scope = () => {
    const { session, dataSources } = open(ctx, sessionId)
    return { session, dataSources: args.dataSourceId ? [pick(dataSources, args.dataSourceId)] : dataSources }
  }
  const { session, dataSources } = scope()
  const scrubber = scrubberOf(ctx, sessionId)
  const hits = searchDocuments(
    ctx,
    dataSources.map((dataSource) => dataSource.id),
    args,
  )
  const found: Scanned[] = []
  for (const dataSource of dataSources) {
    const mine = hits.filter((hit) => hit.dataSourceId === dataSource.id)
    if (!mine.length) continue
    const text = scrubber.scrub(
      mine.map((hit) => `- doc_id: ${hit.docId}\n  title: ${hit.title}\n  author: ${hit.author}\n  ts: ${hit.ts}\n  snippet: ${hit.snippet}`).join("\n"),
    )
    found.push(await scan(ctx, session, dataSource, mine.some((hit) => hit.integrity === "TAINTED") ? "TAINTED" : "CLEAN", text))
  }
  const allowed = scope().dataSources
  const warnings: string[] = []
  const sections: string[] = []
  let allPublic = true
  for (const scanned of found) {
    const dataSource = allowed.find((d) => d.id === scanned.dataSourceId)
    if (!dataSource) continue
    if (release(ctx, sessionId, dataSource, scanned)) warnings.push(warning(dataSource))
    sections.push(`## ${dataSource.name} (data_source_id: ${dataSource.id})\n${scanned.text}`)
    allPublic &&= dataSource.confidentiality === "PUBLIC"
  }
  return { text: [...warnings, capText(sections.join("\n\n") || "No documents matched.")].join("\n"), public: sections.length > 0 && allPublic }
}

type PageArgs = { startLine?: number; endLine?: number; limit?: number }

function paged(body: string, args: PageArgs, tool: string, emptyLabel: string): { range: string; text: string } {
  const page = pageLines(body, { start: args.startLine, end: args.endLine, limit: args.limit, maxBytes: PAGE_BYTES })
  if (page.totalLines === 0) return { range: "lines: 0 of 0", text: emptyLabel }
  if (!page.content && page.shownStart > page.totalLines) {
    return {
      range: `lines: none (${page.totalLines} total)`,
      text: `(start_line ${page.shownStart} is past the end, which has ${page.totalLines} line${page.totalLines === 1 ? "" : "s"})`,
    }
  }
  const range = `lines: ${page.shownStart}-${page.shownEnd} of ${page.totalLines}`
  const requestedEnd = args.endLine !== undefined ? Math.min(page.totalLines, Math.trunc(args.endLine)) : page.totalLines
  const more = page.shownEnd < requestedEnd
  const note =
    more || page.lineTruncated
      ? `\n[Showing lines ${page.shownStart}-${page.shownEnd} of ${page.totalLines}${page.lineTruncated ? " (a long line was shortened)" : ""}${page.shownEnd < page.totalLines ? `; call ${tool} with start_line=${page.shownEnd + 1} to read more` : ""}]`
      : ""
  return { range, text: `${page.content}${note}` }
}

function checkBounds(args: PageArgs): void {
  if (args.startLine !== undefined && args.endLine !== undefined && args.endLine < args.startLine) {
    throw invalid("end_line must be at least start_line.")
  }
}

export async function dataSourceRead(ctx: Ctx, sessionId: string, args: { dataSourceId: string; docId: string } & PageArgs): Promise<BrokerResult> {
  checkBounds(args)
  const { session, dataSources } = open(ctx, sessionId)
  const dataSource = pick(dataSources, args.dataSourceId)
  const doc = getDocument(ctx, dataSource.id, args.docId)
  if (!doc) throw new ApiError(404, "not_found", `Document "${args.docId}" was not found in ${dataSource.name}.`)
  const scrubber = scrubberOf(ctx, sessionId)
  const attachments = attachmentsOf(ctx, dataSource.id, doc.doc_id).map(
    (a) => `- attachment_id: ${a.id} (${a.filename}, ${a.mime_type}, ${a.size_bytes} bytes)`,
  )
  const view = paged(scrubber.scrub(prettyJson(scrubber.scrub(doc.body.replace(/^\uFEFF/, "")))), args, "data_source_read", "(empty document)")
  const header = [`title: ${doc.title}`, `author: ${doc.author}`, `ts: ${doc.ts}`, view.range, ...(attachments.length ? ["attachments:", ...attachments] : [])]
  return guarded(ctx, session, dataSource, doc.integrity, `${header.join("\n")}\n\n${view.text}`)
}

export async function dataSourceReadAttachment(
  ctx: Ctx,
  sessionId: string,
  args: { dataSourceId: string; docId: string; attachmentId: string } & PageArgs,
): Promise<BrokerResult> {
  checkBounds(args)
  const { session, dataSources } = open(ctx, sessionId)
  const dataSource = pick(dataSources, args.dataSourceId)
  const doc = getDocument(ctx, dataSource.id, args.docId)
  const attachment = doc && attachmentsOf(ctx, dataSource.id, doc.doc_id).find((a) => a.id === args.attachmentId)
  if (!doc || !attachment) throw new ApiError(404, "not_found", "That attachment was not found.")
  const about = `filename: ${attachment.filename}\nmime_type: ${attachment.mime_type}\nsize_bytes: ${attachment.size_bytes}`
  const data = readFileSync(join(ctx.paths.dataSourceBlobs, attachment.blob_path))

  if (/^image\//i.test(attachment.mime_type))
    return { ...(await guarded(ctx, session, dataSource, doc.integrity, about)), image: { mimeType: attachment.mime_type.toLowerCase(), data } }
  const isText = TEXT_MIME.test(attachment.mime_type) && !looksBinary(data)
  if (!isText) return guarded(ctx, session, dataSource, doc.integrity, `${about}\n(Binary attachment: its content can't be shown.)`)
  const scrubber = scrubberOf(ctx, sessionId)
  const view = paged(
    scrubber.scrub(prettyJson(scrubber.scrub(data.toString("utf8").replace(/^\uFEFF/, "")), attachment.mime_type)),
    args,
    "data_source_read_attachment",
    "(empty attachment)",
  )
  return guarded(ctx, session, dataSource, doc.integrity, `${about}\n${view.range}\n\n${view.text}`)
}
