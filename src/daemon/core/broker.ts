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
import { attachmentsOf, getDocument, getDof, searchDocuments, type DofRow, type SearchQuery } from "./dofs.ts"
import { piFlagged, piWarning } from "./pi.ts"
import { getSession, isTerminal } from "./sessions.ts"

export type BrokerImage = { mimeType: string; data: Buffer }
export type BrokerResult = { text: string; image?: BrokerImage; public?: boolean }

const TEXT_MIME = /^(text\/|application\/(json|xml|yaml|x-yaml|javascript|x-ndjson|toml|sql)\b|application\/[^\s;]+\+json\b)/i

const denied = (message: string) => new ApiError(403, "broker_denied", message)

function open(ctx: Ctx, sessionId: string): { session: SessionRow; w: WorkspaceRow; dofs: DofRow[] } {
  const session = getSession(ctx, sessionId)
  if (!session || isTerminal(session.status)) throw denied("This session is no longer active.")
  if (session.mode !== "plan") throw denied("Data sources can only be read in Plan mode.")
  const w = sessionAuthorized(ctx, session)
  if (!w) throw denied("Nobody with access to this workspace is driving this session any more.")
  const dofs = ctx.db
    .all<{ resource_id: string }>("SELECT resource_id FROM workspace_resources WHERE workspace_id = ? AND resource_kind = 'dof' ORDER BY resource_id", w.id)
    .filter((link) => usable(ctx, w, "dof", link.resource_id))
    .map((link) => getDof(ctx, link.resource_id)!)
  return { session, w, dofs }
}

function pick(dofs: DofRow[], dofId: string): DofRow {
  const dof = dofs.find((d) => d.id === dofId || d.name === dofId)
  if (!dof) throw denied(`Data source "${dofId}" is not available in this workspace. Call dof_list to see what is.`)
  return dof
}

type Scanned = { dofId: string; integrity: Integrity; text: string; flagged: boolean }

const strictest = (dof: DofRow, integrity: Integrity): Integrity => (dof.integrity === "TAINTED" ? "TAINTED" : integrity)

async function scan(ctx: Ctx, session: SessionRow, dof: DofRow, content: Integrity, text: string): Promise<Scanned> {
  const integrity = strictest(dof, content)
  const flagged = await piFlagged(ctx, {
    workspaceId: session.workspace_id,
    sessionId: session.id,
    source: `data source ${dof.name}`,
    text,
    integrity,
    signal: ctx.runtime.turns.get(session.id)?.abort.signal,
  })
  return { dofId: dof.id, integrity, text, flagged }
}

function release(ctx: Ctx, sessionId: string, dof: DofRow, scanned: Scanned): boolean {
  const integrity = strictest(dof, scanned.integrity)
  const flagged = scanned.flagged || integrity !== scanned.integrity
  recordAccess(ctx, sessionId, { kind: "dof", ref: dof.id, confidentiality: dof.confidentiality, integrity, piFlagged: flagged })
  return flagged
}

const warning = (dof: DofRow) => piWarning(`data source ${dof.name}`)

async function guarded(ctx: Ctx, session: SessionRow, dof: DofRow, content: Integrity, text: string): Promise<{ text: string; public: boolean }> {
  const scanned = await scan(ctx, session, dof, content, capText(scrubberOf(ctx, session.id).scrub(text)))
  const current = open(ctx, session.id).dofs.find((d) => d.id === dof.id)
  if (!current) throw denied(`Data source "${dof.name}" is no longer available in this workspace.`)
  return {
    text: release(ctx, session.id, current, scanned) ? `${warning(current)}\n${scanned.text}` : scanned.text,
    public: current.confidentiality === "PUBLIC",
  }
}

export function dofList(ctx: Ctx, sessionId: string): BrokerResult {
  const { dofs } = open(ctx, sessionId)
  const list = dofs.map((dof) => ({
    dof_id: dof.id,
    name: dof.name,
    kind: dof.kind,
    confidentiality: dof.confidentiality,
    integrity: dof.integrity,
    documents: ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM dof_documents WHERE dof_id = ?", dof.id)!.n,
    last_sync: dof.last_sync,
  }))
  return { text: JSON.stringify(list, null, 2) }
}

export async function dofSearch(ctx: Ctx, sessionId: string, args: SearchQuery & { dofId?: string }): Promise<BrokerResult> {
  const scope = () => {
    const { session, dofs } = open(ctx, sessionId)
    return { session, dofs: args.dofId ? [pick(dofs, args.dofId)] : dofs }
  }
  const { session, dofs } = scope()
  const scrubber = scrubberOf(ctx, sessionId)
  const hits = searchDocuments(
    ctx,
    dofs.map((dof) => dof.id),
    args,
  )
  const found: Scanned[] = []
  for (const dof of dofs) {
    const mine = hits.filter((hit) => hit.dofId === dof.id)
    if (!mine.length) continue
    const text = scrubber.scrub(
      mine.map((hit) => `- doc_id: ${hit.docId}\n  title: ${hit.title}\n  author: ${hit.author}\n  ts: ${hit.ts}\n  snippet: ${hit.snippet}`).join("\n"),
    )
    found.push(await scan(ctx, session, dof, mine.some((hit) => hit.integrity === "TAINTED") ? "TAINTED" : "CLEAN", text))
  }
  const allowed = scope().dofs
  const warnings: string[] = []
  const sections: string[] = []
  let allPublic = true
  for (const scanned of found) {
    const dof = allowed.find((d) => d.id === scanned.dofId)
    if (!dof) continue
    if (release(ctx, sessionId, dof, scanned)) warnings.push(warning(dof))
    sections.push(`## ${dof.name} (dof_id: ${dof.id})\n${scanned.text}`)
    allPublic &&= dof.confidentiality === "PUBLIC"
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

export async function dofRead(ctx: Ctx, sessionId: string, args: { dofId: string; docId: string } & PageArgs): Promise<BrokerResult> {
  checkBounds(args)
  const { session, dofs } = open(ctx, sessionId)
  const dof = pick(dofs, args.dofId)
  const doc = getDocument(ctx, dof.id, args.docId)
  if (!doc) throw new ApiError(404, "not_found", `Document "${args.docId}" was not found in ${dof.name}.`)
  const scrubber = scrubberOf(ctx, sessionId)
  const attachments = attachmentsOf(ctx, dof.id, doc.doc_id).map((a) => `- attachment_id: ${a.id} (${a.filename}, ${a.mime_type}, ${a.size_bytes} bytes)`)
  const view = paged(scrubber.scrub(prettyJson(scrubber.scrub(doc.body.replace(/^\uFEFF/, "")))), args, "dof_read", "(empty document)")
  const header = [`title: ${doc.title}`, `author: ${doc.author}`, `ts: ${doc.ts}`, view.range, ...(attachments.length ? ["attachments:", ...attachments] : [])]
  return guarded(ctx, session, dof, doc.integrity, `${header.join("\n")}\n\n${view.text}`)
}

export async function dofReadAttachment(
  ctx: Ctx,
  sessionId: string,
  args: { dofId: string; docId: string; attachmentId: string } & PageArgs,
): Promise<BrokerResult> {
  checkBounds(args)
  const { session, dofs } = open(ctx, sessionId)
  const dof = pick(dofs, args.dofId)
  const doc = getDocument(ctx, dof.id, args.docId)
  const attachment = doc && attachmentsOf(ctx, dof.id, doc.doc_id).find((a) => a.id === args.attachmentId)
  if (!doc || !attachment) throw new ApiError(404, "not_found", "That attachment was not found.")
  const about = `filename: ${attachment.filename}\nmime_type: ${attachment.mime_type}\nsize_bytes: ${attachment.size_bytes}`
  const data = readFileSync(join(ctx.paths.dofBlobs, attachment.blob_path))

  if (/^image\//i.test(attachment.mime_type))
    return { ...(await guarded(ctx, session, dof, doc.integrity, about)), image: { mimeType: attachment.mime_type.toLowerCase(), data } }
  const isText = TEXT_MIME.test(attachment.mime_type) && !looksBinary(data)
  if (!isText) return guarded(ctx, session, dof, doc.integrity, `${about}\n(Binary attachment: its content can't be shown.)`)
  const scrubber = scrubberOf(ctx, sessionId)
  const view = paged(
    scrubber.scrub(prettyJson(scrubber.scrub(data.toString("utf8").replace(/^\uFEFF/, "")), attachment.mime_type)),
    args,
    "dof_read_attachment",
    "(empty attachment)",
  )
  return guarded(ctx, session, dof, doc.integrity, `${about}\n${view.range}\n\n${view.text}`)
}
