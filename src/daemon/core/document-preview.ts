import { closeSync, constants, fstatSync } from "node:fs"

import type { SearchAttachmentParams, SearchDocumentParams } from "../../shared/api.ts"
import { prettyJson, trimUtf8End } from "../../shared/exec.ts"
import type { SearchDocument } from "../../shared/model.ts"
import type { Ctx } from "../context.ts"
import type { WorkspaceRow } from "../db/rows.ts"
import { notFound } from "../errors.ts"
import { openBeneath } from "../fs-safe.ts"
import { eligible, memberWorkspaces, readableDataSource } from "./acl.ts"
import { attachmentsOf, getDocument, type DataSourceRow } from "./data-sources.ts"
import { attachmentFor } from "./search-requests.ts"
import { spendBlocked } from "./usage.ts"

const MAX_PREVIEW_BYTES = 64 * 1024
const MAX_LEAD_LINES = 15

type Window = Pick<SearchDocument, "startLine" | "endLine" | "lines" | "truncatedByBytes">

function readLines(all: string[], from: number, limit: number, step: 1 | -1): Window {
  const lines: string[] = []
  let used = 0
  for (let n = from; n >= 1 && n <= all.length && lines.length < limit; n += step) {
    const line = all[n - 1]!
    const size = Buffer.byteLength(line) + (lines.length ? 1 : 0)
    if (used + size > MAX_PREVIEW_BYTES) {
      if (lines.length) break
      const cut = trimUtf8End(Buffer.from(line).subarray(0, MAX_PREVIEW_BYTES)).toString("utf8")
      return { startLine: from, endLine: from, lines: [cut], truncatedByBytes: true }
    }
    lines.push(line)
    used += size
  }
  if (step === -1) lines.reverse()
  const startLine = step === 1 ? from : from - lines.length + 1
  return { startLine, endLine: startLine + lines.length - 1, lines, truncatedByBytes: false }
}

function windowOf(all: string[], params: SearchDocumentParams): Window {
  if (!all.length) return { startLine: 1, endLine: 0, lines: [], truncatedByBytes: false }
  if (params.end_line !== undefined) return readLines(all, Math.min(params.end_line, all.length), params.limit, -1)
  if (params.focus_line !== undefined) {
    const target = Math.min(params.focus_line, all.length)
    const lead = Math.min(MAX_LEAD_LINES, Math.floor((params.limit - 1) / 2))
    const shown = readLines(all, Math.max(1, target - lead), params.limit, 1)
    return shown.endLine >= target ? shown : readLines(all, target, params.limit, 1)
  }
  const start = params.start_line ?? 1
  return start > all.length ? { startLine: start, endLine: 0, lines: [], truncatedByBytes: false } : readLines(all, start, params.limit, 1)
}

function sourceUrl(metadata: string): string | null {
  const value = (JSON.parse(metadata) as { source_url?: unknown }).source_url
  const url = typeof value === "string" ? URL.parse(value) : null
  return url && /^https?:$/.test(url.protocol) && !url.username && !url.password ? url.href : null
}

function eligibleWorkspaces(ctx: Ctx, userId: string, dataSource: DataSourceRow, currentId: string | undefined): SearchDocument["eligibleWorkspaces"] {
  const enabledOn = new Set(
    ctx.db
      .all<{ workspace_id: string }>("SELECT workspace_id FROM workspace_resources WHERE resource_kind = 'data_source' AND resource_id = ?", dataSource.id)
      .map((row) => row.workspace_id),
  )
  const ownerLabel = (w: WorkspaceRow) =>
    ctx.db.get<{ label: string }>(
      w.owner_kind === "user" ? "SELECT username AS label FROM users WHERE id = ?" : "SELECT name AS label FROM groups WHERE id = ?",
      w.owner_id,
    )!.label
  return memberWorkspaces(ctx, userId)
    .filter((w) => !w.config_invalid && enabledOn.has(w.id) && eligible(ctx, w, "data_source", dataSource))
    .sort((a, b) => Number(b.id === currentId) - Number(a.id === currentId))
    .map((w) => ({ id: w.id, name: w.name, ownerLabel: ownerLabel(w) }))
}

export function previewDocument(ctx: Ctx, userId: string, params: SearchDocumentParams): SearchDocument {
  const dataSource = readableDataSource(ctx, userId, params.data_source_id)
  const doc = dataSource && getDocument(ctx, dataSource.id, params.doc_id)
  if (!dataSource || !doc) throw notFound("That document")
  const body = doc.body.replace(/^\uFEFF/, "")
  const text = prettyJson(body)
  const all = text.split("\n")
  if (all.at(-1) === "") all.pop()
  const shown = windowOf(all, params)
  return {
    dataSourceId: dataSource.id,
    dataSourceName: dataSource.name,
    dataSourceKind: dataSource.kind,
    confidentiality: dataSource.confidentiality,
    integrity: dataSource.integrity === "TAINTED" ? "TAINTED" : doc.integrity,
    docId: doc.doc_id,
    title: doc.title,
    author: doc.author,
    ts: doc.ts,
    sourceUrl: sourceUrl(doc.metadata),
    prettyPrintedJson: text !== body,
    ...shown,
    totalLines: all.length,
    hasMoreBefore: shown.startLine > 1,
    hasMoreAfter: shown.endLine > 0 && shown.endLine < all.length,
    attachments: attachmentsOf(ctx, dataSource.id, doc.doc_id).map((a) => ({ id: a.id, filename: a.filename, mimeType: a.mime_type, sizeBytes: a.size_bytes })),
    eligibleWorkspaces: eligibleWorkspaces(ctx, userId, dataSource, params.current_workspace_id),
    paused: spendBlocked(ctx, null) === "paused",
  }
}

export function openAttachment(ctx: Ctx, userId: string, params: SearchAttachmentParams): { fd: number; filename: string } {
  const key = { dataSourceId: params.data_source_id, docId: params.doc_id, attachmentId: params.attachment_id }
  const { filename, sha256 } = attachmentFor(ctx, userId, key)
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw notFound("That attachment")
  let fd: number
  try {
    fd = openBeneath(ctx.paths.dataSourceBlobs, [key.dataSourceId, sha256], constants.O_RDONLY)
  } catch (e) {
    if (["ENOENT", "ENOTDIR", "ELOOP", "ENXIO"].includes((e as NodeJS.ErrnoException).code ?? "")) throw notFound("That attachment")
    throw e
  }
  if (fstatSync(fd).isFile()) return { fd, filename }
  closeSync(fd)
  throw notFound("That attachment")
}
