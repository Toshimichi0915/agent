import { timingSafeEqual } from "node:crypto"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { z } from "zod"

import type { Confidentiality, Integrity, Principal } from "../../shared/model.ts"
import type { Ctx } from "../context.ts"
import { newId, nowIso, randomToken, sha256hex } from "../crypto.ts"
import { fold, sameFold } from "../db/index.ts"
import type { UserRow } from "../db/rows.ts"
import { ApiError, conflict, invalid, notFound, unauthorized } from "../errors.ts"
import { now, removeTree } from "../fs-safe.ts"
import { principalsExist, requireSysAdmin } from "./acl.ts"
import { getIntegration } from "./integrations.ts"
import { revalidate } from "./revalidate.ts"

export type DataSourceKind = "slack" | "discord" | "github" | "push" | "workspace_logs"
export type DataSourceRow = {
  id: string
  name: string
  kind: DataSourceKind
  owner_workspace_id: string | null
  integration_id: string | null
  confidentiality: Confidentiality
  integrity: Integrity
  source_config: string
  ingest_token_hash: string | null
  cursor: string | null
  last_sync: string | null
  created: string
  generation?: number
}
export type DocumentRow = {
  id: number
  data_source_id: string
  doc_id: string
  title: string
  author: string
  ts: string
  integrity: Integrity
  body: string
  metadata: string
  updated: string
}
export type AttachmentRow = {
  id: string
  data_source_id: string
  doc_id: string
  filename: string
  mime_type: string
  size_bytes: number
  sha256: string
  blob_path: string
  created: string
}

export type DataSourceInput = {
  name: string
  integrationId: string | null
  confidentiality: Confidentiality
  integrity: Integrity
  sourceConfig: string
  acl: Principal[]
}
export type AttachmentInput = { filename: string; mimeType: string; data: Buffer }
export type DocumentInput = {
  docId: string
  title?: string
  author?: string
  ts?: string
  integrity?: Integrity
  body: string
  metadata?: Record<string, unknown>
  attachments?: AttachmentInput[]
}

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024
export const MAX_BODY_BYTES = 4 * 1024 * 1024
const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/
const TOKEN_PREFIX = "hortus_ds_"
const TRUNCATED = "\n\n[truncated: the rest of this document did not fit in 4 MB]"

export function fitBody(body: string): string {
  const bytes = Buffer.from(body)
  if (bytes.length <= MAX_BODY_BYTES) return body
  return (
    bytes
      .subarray(0, MAX_BODY_BYTES - Buffer.byteLength(TRUNCATED))
      .toString()
      .replace(/\uFFFD$/, "") + TRUNCATED
  )
}

function instant(name: string, value: string): string {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) throw invalid(`${name} must be a date and time such as 2026-01-31T09:00:00Z.`)
  return date.toISOString()
}

const SOURCE_SCHEMAS = {
  slack: z.object({ channels: z.array(z.string().regex(/^[A-Z0-9]+$/, "Slack channel IDs look like C0123ABCD")).min(1, "List at least one channel ID") }),
  discord: z.object({
    guild_id: z.string().regex(/^\d*$/).optional(),
    channels: z.array(z.string().regex(/^\d+$/, "Discord channel IDs are numbers")).min(1, "List at least one channel ID"),
  }),
  github: z.object({
    repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "Use the form owner/repository"),
    include: z
      .array(z.enum(["issues", "pulls"]))
      .min(1)
      .default(["issues", "pulls"]),
  }),
  push: z.object({}),
}
export type SourceConfig = { [K in keyof typeof SOURCE_SCHEMAS]: z.infer<(typeof SOURCE_SCHEMAS)[K]> }

const generationOf = (ctx: Ctx, id: string) => ctx.runtime.dataSourceGenerations.get(id) ?? 0

export function getDataSource(ctx: Ctx, id: string): DataSourceRow | undefined {
  const row = ctx.db.get<DataSourceRow>("SELECT * FROM data_sources WHERE id = ?", id)
  return row && { ...row, generation: generationOf(ctx, id) }
}

export function discardDocuments(ctx: Ctx, dataSourceId: string): void {
  ctx.db.run("DELETE FROM data_source_documents WHERE data_source_id = ?", dataSourceId)
  ctx.db.run("UPDATE data_sources SET cursor = NULL, last_sync = NULL WHERE id = ?", dataSourceId)
  ctx.runtime.syncErrors.delete(dataSourceId)
  ctx.runtime.dataSourceGenerations.set(dataSourceId, generationOf(ctx, dataSourceId) + 1)
  ctx.db.after(() => now(removeTree(join(ctx.paths.dataSourceBlobs, dataSourceId))))
}
export const sourceConfigOf = <K extends keyof SourceConfig>(dataSource: DataSourceRow) => JSON.parse(dataSource.source_config) as SourceConfig[K]

function parseSource(kind: keyof typeof SOURCE_SCHEMAS, text: string): string {
  let raw: unknown
  try {
    raw = JSON.parse(text.trim() || "{}")
  } catch {
    throw invalid("The source settings are not valid JSON.")
  }
  const parsed = SOURCE_SCHEMAS[kind].safeParse(raw)
  if (!parsed.success) throw invalid(`Source settings: ${parsed.error.issues[0]!.path.join(".") || "value"}: ${parsed.error.issues[0]!.message}`)
  return JSON.stringify(parsed.data)
}

function validated(ctx: Ctx, kind: keyof typeof SOURCE_SCHEMAS, input: DataSourceInput, exceptId = "") {
  const name = input.name.trim()
  if (!NAME.test(name)) throw invalid("Names use letters, digits, ., - and _ (up to 64 characters).")
  if (ctx.db.get("SELECT 1 FROM data_sources WHERE name = ? AND id != ?", name, exceptId)) throw conflict(`A data source named "${name}" already exists.`)
  const acl = input.confidentiality === "PUBLIC" ? [] : [...new Map(input.acl.map((p) => [`${p.kind}:${p.id}`, p])).values()]
  if (input.confidentiality === "PRIVATE" && !acl.length) throw invalid("Choose who can read this data source.")
  if (!principalsExist(ctx, acl)) throw invalid("Someone on the access list no longer exists.")
  let integrationId: string | null = null
  if (kind !== "push") {
    const integration = getIntegration(ctx, input.integrationId)
    if (!integration) throw invalid("Choose an integration.")
    if (integration.platform !== kind) throw invalid(`A ${kind} data source needs a ${kind} integration.`)
    integrationId = integration.id
  }
  return { name, acl, integrationId, source: parseSource(kind, input.sourceConfig) }
}

function writeAcl(ctx: Ctx, id: string, acl: Principal[]): void {
  ctx.db.run("DELETE FROM resource_acls WHERE resource_kind = 'data_source' AND resource_id = ?", id)
  for (const p of acl)
    ctx.db.run("INSERT INTO resource_acls (resource_kind, resource_id, principal_kind, principal_id) VALUES ('data_source', ?, ?, ?)", id, p.kind, p.id)
}

function managed(ctx: Ctx, actor: UserRow, id: string): DataSourceRow & { kind: keyof typeof SOURCE_SCHEMAS } {
  requireSysAdmin(ctx, actor)
  const dataSource = getDataSource(ctx, id)
  if (!dataSource) throw notFound("Data source")
  if (dataSource.kind === "workspace_logs") throw conflict("Past session logs belong to their workspace and can't be changed.")
  return dataSource as DataSourceRow & { kind: keyof typeof SOURCE_SCHEMAS }
}

export function createDataSource(
  ctx: Ctx,
  actor: UserRow,
  input: DataSourceInput & { kind: keyof typeof SOURCE_SCHEMAS },
): { id: string; token: string | null } {
  return ctx.db.tx(() => {
    requireSysAdmin(ctx, actor)
    const { name, acl, integrationId, source } = validated(ctx, input.kind, input)
    const id = newId("ds")
    const token = input.kind === "push" ? TOKEN_PREFIX + randomToken() : null
    ctx.db.run(
      "INSERT INTO data_sources (id, name, kind, integration_id, confidentiality, integrity, source_config, ingest_token_hash, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      id,
      name,
      input.kind,
      integrationId,
      input.confidentiality,
      input.integrity,
      source,
      token && sha256hex(token),
      nowIso(),
    )
    writeAcl(ctx, id, acl)
    return { id, token }
  })
}

export function updateDataSource(ctx: Ctx, actor: UserRow, id: string, input: DataSourceInput): void {
  ctx.db.tx(() => {
    const dataSource = managed(ctx, actor, id)
    const { name, acl, integrationId, source } = validated(ctx, dataSource.kind, input, id)
    if (source !== dataSource.source_config || integrationId !== dataSource.integration_id) discardDocuments(ctx, id)
    ctx.db.run(
      "UPDATE data_sources SET name = ?, integration_id = ?, confidentiality = ?, integrity = ?, source_config = ? WHERE id = ?",
      name,
      integrationId,
      input.confidentiality,
      input.integrity,
      source,
      id,
    )
    if (input.integrity === "TAINTED" || dataSource.kind !== "push")
      ctx.db.run("UPDATE data_source_documents SET integrity = ? WHERE data_source_id = ?", input.integrity, id)
    writeAcl(ctx, id, acl)
    revalidate(ctx)
  })
}

export function rotateDataSourceToken(ctx: Ctx, actor: UserRow, id: string): string {
  return ctx.db.tx(() => {
    const dataSource = managed(ctx, actor, id)
    if (dataSource.kind !== "push") throw conflict("Only push data sources have an ingest token.")
    const token = TOKEN_PREFIX + randomToken()
    ctx.db.run("UPDATE data_sources SET ingest_token_hash = ? WHERE id = ?", sha256hex(token), id)
    return token
  })
}

export function deleteDataSource(ctx: Ctx, actor: UserRow, id: string): void {
  ctx.db.tx(() => {
    managed(ctx, actor, id)
    ctx.db.run("DELETE FROM data_sources WHERE id = ?", id)
    ctx.db.run("DELETE FROM resource_acls WHERE resource_kind = 'data_source' AND resource_id = ?", id)
    ctx.db.run("DELETE FROM workspace_resources WHERE resource_kind = 'data_source' AND resource_id = ?", id)
    ctx.db.after(() => now(removeTree(join(ctx.paths.dataSourceBlobs, id))))
    revalidate(ctx)
  })
}

export function dataSourceForToken(ctx: Ctx, id: string, authorization: string | undefined): DataSourceRow {
  const token = /^Bearer (\S+)$/i.exec(authorization ?? "")?.[1]
  const dataSource = getDataSource(ctx, id)
  const expected = Buffer.from(dataSource?.ingest_token_hash ?? sha256hex(""), "hex")
  const ok = timingSafeEqual(Buffer.from(sha256hex(token ?? ""), "hex"), expected)
  if (!dataSource || dataSource.kind !== "push" || !token || !ok) throw unauthorized("That ingest token is not valid for this data source.")
  return dataSource
}

function dropUnusedBlobs(ctx: Ctx, dataSourceId: string, hashes: string[]): void {
  for (const hash of new Set(hashes)) {
    if (!ctx.db.get("SELECT 1 FROM data_source_attachments WHERE data_source_id = ? AND sha256 = ?", dataSourceId, hash))
      rmSync(join(ctx.paths.dataSourceBlobs, dataSourceId, hash), { force: true })
  }
}

export function upsertDocument(ctx: Ctx, dataSource: DataSourceRow, doc: DocumentInput): void {
  const docId = doc.docId.trim()
  if (!docId || docId.length > 512) throw invalid("doc_id is required (up to 512 characters).")
  const ts = doc.ts ? instant("ts", doc.ts) : undefined
  if (Buffer.byteLength(doc.body) > MAX_BODY_BYTES)
    throw new ApiError(413, "document_too_large", "Document bodies can be up to 4 MB. Put larger content in an attachment.")
  for (const attachment of doc.attachments ?? []) {
    if (attachment.data.length > MAX_ATTACHMENT_BYTES) throw new ApiError(413, "attachment_too_large", `"${attachment.filename}" is larger than 20 MB.`)
  }
  const dir = join(ctx.paths.dataSourceBlobs, dataSource.id)
  const attachments = (doc.attachments ?? []).map((attachment) => ({ ...attachment, sha256: sha256hex(attachment.data) }))
  if (attachments.length) mkdirSync(dir, { recursive: true, mode: 0o700 })
  for (const attachment of attachments) writeFileSync(join(dir, attachment.sha256), attachment.data, { mode: 0o600 })

  try {
    ctx.db.tx(() => {
      const current = getDataSource(ctx, dataSource.id)
      if (!current) throw notFound("Data source")
      if (dataSource.generation !== undefined && current.generation !== dataSource.generation)
        throw conflict("The data source's settings changed while it was being updated. Try again.")
      const now = nowIso()
      ctx.db.run(
        `INSERT INTO data_source_documents (data_source_id, doc_id, title, author, ts, integrity, body, metadata, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(data_source_id, doc_id) DO UPDATE SET title = excluded.title, author = excluded.author, ts = excluded.ts, integrity = excluded.integrity,
           body = excluded.body, metadata = excluded.metadata, updated = excluded.updated`,
        dataSource.id,
        docId,
        (doc.title ?? "").slice(0, 500),
        (doc.author ?? "").slice(0, 200),
        ts ?? now,
        current.integrity === "TAINTED" ? "TAINTED" : (doc.integrity ?? "CLEAN"),
        doc.body,
        JSON.stringify(doc.metadata ?? {}),
        now,
      )
      if (dataSource.kind === "push") ctx.db.run("UPDATE data_sources SET last_sync = ? WHERE id = ?", now, dataSource.id)
      if (!doc.attachments) return
      const previous = ctx.db
        .all<{ sha256: string }>("SELECT sha256 FROM data_source_attachments WHERE data_source_id = ? AND doc_id = ?", dataSource.id, docId)
        .map((row) => row.sha256)
      ctx.db.run("DELETE FROM data_source_attachments WHERE data_source_id = ? AND doc_id = ?", dataSource.id, docId)
      for (const attachment of attachments) {
        ctx.db.run(
          "INSERT INTO data_source_attachments (id, data_source_id, doc_id, filename, mime_type, size_bytes, sha256, blob_path, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          newId("att"),
          dataSource.id,
          docId,
          attachment.filename.slice(0, 255) || "attachment",
          attachment.mimeType || "application/octet-stream",
          attachment.data.length,
          attachment.sha256,
          join(dataSource.id, attachment.sha256),
          now,
        )
      }
      ctx.db.after(() => dropUnusedBlobs(ctx, dataSource.id, previous))
    })
  } catch (error) {
    dropUnusedBlobs(
      ctx,
      dataSource.id,
      attachments.map((attachment) => attachment.sha256),
    )
    throw error
  }
}

export function deleteDocument(ctx: Ctx, dataSourceId: string, docId: string): boolean {
  return ctx.db.tx(() => {
    const hashes = ctx.db
      .all<{ sha256: string }>("SELECT sha256 FROM data_source_attachments WHERE data_source_id = ? AND doc_id = ?", dataSourceId, docId)
      .map((row) => row.sha256)
    const removed = ctx.db.run("DELETE FROM data_source_documents WHERE data_source_id = ? AND doc_id = ?", dataSourceId, docId).changes > 0
    ctx.db.after(() => dropUnusedBlobs(ctx, dataSourceId, hashes))
    return removed
  })
}

export type SearchHit = { dataSourceId: string; docId: string; title: string; author: string; ts: string; integrity: Integrity; snippet: string }
export type SearchQuery = { q: string; since?: string; until?: string; limit?: number }

const SNIPPET_RADIUS = 120
const foldsBeyondAscii = (token: string) => /\P{ASCII}/u.test(token) && token.toLowerCase() !== token.toUpperCase()
const likePattern = (token: string) => `%${token.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`

function spellings(token: string): string[] {
  const [first, second] = [...token]
  const heads = sameFold(first!)
  return (second === undefined ? heads : heads.flatMap((head) => sameFold(second).map((next) => head + next))).map(likePattern)
}

type HitRow = Pick<DocumentRow, "data_source_id" | "doc_id" | "title" | "author" | "ts" | "integrity"> & { size: number; start: number; slice: string }

const SLICE_START = `max(1, instr(fold(d.body), fold(?)) - ${SNIPPET_RADIUS})`
const HIT_COLUMNS = `d.data_source_id, d.doc_id, d.title, d.author, d.ts, d.integrity, length(d.body) AS size, ${SLICE_START} AS start, substr(d.body, ${SLICE_START}, ${3 * SNIPPET_RADIUS}) AS slice`

function snippet(row: HitRow, tokens: string[]): string {
  const { slice } = row
  const lower = fold(slice)
  const at = Math.max(0, Math.min(...tokens.map((token) => lower.indexOf(fold(token))).filter((index) => index >= 0), slice.length))
  const start = Math.max(0, at === slice.length ? 0 : at - SNIPPET_RADIUS)
  const end = Math.min(slice.length, start + 2 * SNIPPET_RADIUS)
  const before = row.start > 1 || start > 0
  const after = row.start - 1 + end < row.size
  return `${before ? "..." : ""}${slice.slice(start, end).replace(/\s+/g, " ").trim()}${after ? "..." : ""}`
}

const MAX_SEARCH_WORDS = 16

const searchWords = (q: string) => [...new Set(q.split(/\s+/).filter(Boolean))].slice(0, MAX_SEARCH_WORDS)
const ftsMatch = (tokens: string[]) => tokens.map((token) => `"${token.replaceAll('"', '""')}"`).join(" ")

function likeFilters(tokens: string[]): { filters: string[]; params: string[] } {
  const filters: string[] = []
  const params: string[] = []
  for (const token of tokens) {
    const folded = foldsBeyondAscii(token)
    const patterns = folded ? spellings(token) : [likePattern(token)]
    const like = (column: string) => `(${patterns.map(() => `${column} LIKE ? ESCAPE '\\'`).join(" OR ")})`
    const contains = (column: string) => (folded ? `(${like(column)} AND instr(fold(${column}), fold(?)) > 0)` : like(column))
    filters.push(`(${contains("d.title")} OR ${contains("d.author")} OR ${contains("d.body")})`)
    params.push(
      ...Array<string[]>(3)
        .fill(folded ? [...patterns, token] : patterns)
        .flat(),
    )
  }
  return { filters, params }
}

export function documentFilter(q: string): { filters: string[]; params: string[] } {
  const tokens = searchWords(q)
  if (!tokens.length) return { filters: [], params: [] }
  if (tokens.some((token) => [...token].length < 3)) return likeFilters(tokens)
  return { filters: ["d.id IN (SELECT rowid FROM data_source_search_fts WHERE data_source_search_fts MATCH ?)"], params: [ftsMatch(tokens)] }
}

export function searchDocuments(ctx: Ctx, dataSourceIds: string[], query: SearchQuery): SearchHit[] {
  const tokens = searchWords(query.q)
  if (!tokens.length || !dataSourceIds.length) return []
  const limit = Math.min(Math.max(Math.trunc(query.limit ?? 20), 1), 100)
  const filters = [`d.data_source_id IN (${dataSourceIds.map(() => "?").join(", ")})`]
  const params: string[] = [...dataSourceIds]
  for (const [bound, value] of [
    [">=", query.since],
    ["<=", query.until],
  ] as const) {
    if (!value) continue
    filters.push(`d.ts ${bound} ?`)
    params.push(instant(bound === ">=" ? "since" : "until", value))
  }

  let ids: number[]
  if (tokens.some((token) => [...token].length < 3)) {
    const likes = likeFilters(tokens)
    filters.push(...likes.filters)
    params.push(...likes.params)
    ids = ctx.db
      .all<{ id: number }>(`SELECT d.id FROM data_source_documents d WHERE ${filters.join(" AND ")} ORDER BY d.ts DESC, d.id DESC LIMIT ?`, ...params, limit)
      .map((row) => row.id)
  } else {
    const match = ftsMatch(tokens)
    ids = ctx.db
      .all<{ id: number }>(
        `SELECT d.id FROM data_source_search_fts f JOIN data_source_documents d ON d.id = f.rowid WHERE data_source_search_fts MATCH ? AND ${filters.join(" AND ")} ORDER BY f.rank, d.ts DESC LIMIT ?`,
        match,
        ...params,
        limit,
      )
      .map((row) => row.id)
  }
  const found = ctx.db.all<HitRow & { id: number }>(
    `SELECT d.id, ${HIT_COLUMNS} FROM data_source_documents d WHERE d.id IN (${ids.map(() => "?").join(", ")})`,
    tokens[0]!,
    tokens[0]!,
    ...ids,
  )
  const rows = ids.flatMap((id) => found.find((row) => row.id === id) ?? [])
  return rows.map((row) => ({
    dataSourceId: row.data_source_id,
    docId: row.doc_id,
    title: row.title,
    author: row.author,
    ts: row.ts,
    integrity: row.integrity,
    snippet: snippet(row, tokens),
  }))
}

export const getDocument = (ctx: Ctx, dataSourceId: string, docId: string) =>
  ctx.db.get<DocumentRow>("SELECT * FROM data_source_documents WHERE data_source_id = ? AND doc_id = ?", dataSourceId, docId)
export const attachmentsOf = (ctx: Ctx, dataSourceId: string, docId: string) =>
  ctx.db.all<AttachmentRow>("SELECT * FROM data_source_attachments WHERE data_source_id = ? AND doc_id = ? ORDER BY filename, id", dataSourceId, docId)
