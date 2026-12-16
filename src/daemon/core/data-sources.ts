import { timingSafeEqual } from "node:crypto"
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { z } from "zod"

import type { Confidentiality, Integrity, Principal } from "../../shared/model.ts"
import type { Ctx } from "../context.ts"
import { newId, nowIso, randomToken, sha256hex } from "../crypto.ts"
import type { UserRow } from "../db/rows.ts"
import { ApiError, conflict, invalid, notFound, unauthorized } from "../errors.ts"
import { now, removeTree } from "../fs-safe.ts"
import { principalsExist, requireSysAdmin } from "./acl.ts"
import { canonicalEmbeddingModelKey } from "./embedding-presets.ts"
import { writeDocChunksInTx } from "./embeddings.ts"
import {
  fuseAndFormatHits,
  lexicalSearchDocuments,
  likeTokenFilters,
  type SearchHit as HybridSearchHit,
  type SearchQuery as HybridSearchQuery,
} from "./hybrid-search.ts"
import { getIntegration } from "./integrations.ts"
import { revalidate } from "./revalidate.ts"
import { recheckSearchRequests } from "./search-requests.ts"
import {
  chunkDocument,
  computeSearchHash,
  containsCjk,
  normalizeDocTs,
  stripWorkspaceLogEchoLines,
  tokenizeForIndex,
  tokenizeForIndexAsync,
  type DocChunk,
} from "./search-text.ts"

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
  search_hash: string | null
  chunks_dirty: number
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
  ctx.db.after(() => {
    recheckSearchRequests(ctx)
    now(removeTree(join(ctx.paths.dataSourceBlobs, dataSourceId)))
  })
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
    ctx.db.run("DELETE FROM data_source_documents WHERE data_source_id = ?", id)
    ctx.db.run("DELETE FROM data_sources WHERE id = ?", id)
    ctx.db.run("DELETE FROM resource_acls WHERE resource_kind = 'data_source' AND resource_id = ?", id)
    ctx.db.run("DELETE FROM workspace_resources WHERE resource_kind = 'data_source' AND resource_id = ?", id)
    ctx.db.after(() => {
      recheckSearchRequests(ctx)
      now(removeTree(join(ctx.paths.dataSourceBlobs, id)))
    })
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
  recheckSearchRequests(ctx)
  for (const hash of new Set(hashes)) {
    if (!ctx.db.get("SELECT 1 FROM data_source_attachments WHERE data_source_id = ? AND sha256 = ?", dataSourceId, hash))
      rmSync(join(ctx.paths.dataSourceBlobs, dataSourceId, hash), { force: true })
  }
}

type PreparedIndex = {
  searchHash: string
  titleTok?: string
  authorTok?: string
  bodyTok?: string
  chunks?: DocChunk[]
}

class RetryIndexPrep extends Error {}

export function syncDocumentSearchIndexInTx(
  ctx: Ctx,
  input: {
    docRowid: number
    dataSourceId: string
    isWorkspaceLogs: boolean
    title: string
    author: string
    body: string
    searchHash: string
    existingSearchHash: string | null
    existingChunksDirty: number
    prepared?: PreparedIndex
    deferLargeCjk?: boolean
  },
): void {
  const mode = ctx.config.data_source_search.embedding.mode
  const modelKey = canonicalEmbeddingModelKey(ctx.config.data_source_search.embedding)
  const hashChanged = input.existingSearchHash !== input.searchHash
  const needsChunks = mode !== "off" && modelKey !== null && (hashChanged || input.existingChunksDirty === 1)

  if (hashChanged && input.deferLargeCjk && input.body.length > 64 * 1024 && containsCjk(input.body)) {
    ctx.db.run("UPDATE data_source_documents SET search_hash = NULL, chunks_dirty = 1 WHERE id = ?", input.docRowid)
    ctx.db.run("DELETE FROM data_source_chunks WHERE doc_rowid = ?", input.docRowid)
    ctx.db.after(() => ctx.embeddings.wake())
    return
  }

  let wakeWorker = false
  if (hashChanged) {
    const bodyText = input.isWorkspaceLogs ? stripWorkspaceLogEchoLines(input.body) : input.body
    const titleTok = input.prepared?.titleTok ?? tokenizeForIndex(input.title)
    const authorTok = input.prepared?.authorTok ?? tokenizeForIndex(input.author)
    const bodyTok = input.prepared?.bodyTok ?? tokenizeForIndex(bodyText)
    ctx.db.run("INSERT OR REPLACE INTO data_source_terms_fts(rowid, title, author, body) VALUES (?, ?, ?, ?)", input.docRowid, titleTok, authorTok, bodyTok)
    if (mode === "off") {
      ctx.db.run("DELETE FROM data_source_chunks WHERE doc_rowid = ?", input.docRowid)
      ctx.db.run("UPDATE data_source_documents SET search_hash = ?, chunks_dirty = 1 WHERE id = ?", input.searchHash, input.docRowid)
    } else {
      ctx.db.run("UPDATE data_source_documents SET search_hash = ? WHERE id = ?", input.searchHash, input.docRowid)
    }
  }

  if (needsChunks && modelKey) {
    const chunks = input.prepared?.chunks ?? chunkDocument(input.title, input.body, { isWorkspaceLogs: input.isWorkspaceLogs })
    writeDocChunksInTx(ctx, input.docRowid, input.dataSourceId, modelKey, chunks)
    ctx.db.run("UPDATE data_source_documents SET chunks_dirty = 0 WHERE id = ?", input.docRowid)
    if (chunks.length > 0) wakeWorker = true
  }

  if (wakeWorker) ctx.db.after(() => ctx.embeddings.wake())
}

function validateAndPrepareInputs(ctx: Ctx, dataSource: DataSourceRow, doc: DocumentInput) {
  const docId = doc.docId.trim()
  if (!docId || docId.length > 512) throw invalid("doc_id is required (up to 512 characters).")
  const ts = doc.ts !== undefined ? normalizeDocTs(doc.ts, dataSource.kind === "push" ? "strict" : "lenient") : undefined
  if (Buffer.byteLength(doc.body) > MAX_BODY_BYTES)
    throw new ApiError(413, "document_too_large", "Document bodies can be up to 4 MB. Put larger content in an attachment.")
  for (const attachment of doc.attachments ?? []) {
    if (attachment.data.length > MAX_ATTACHMENT_BYTES) throw new ApiError(413, "attachment_too_large", `"${attachment.filename}" is larger than 20 MB.`)
  }
  const title = (doc.title ?? "").slice(0, 500)
  const author = (doc.author ?? "").slice(0, 200)
  const searchHash = computeSearchHash(title, author, doc.body)
  const attachments = (doc.attachments ?? []).map((attachment) => ({ ...attachment, sha256: sha256hex(attachment.data) }))
  return { docId, ts, title, author, searchHash, attachments, isWorkspaceLogs: dataSource.kind === "workspace_logs" }
}

function buildPreparedSync(
  input: { title: string; author: string; body: string; searchHash: string; isWorkspaceLogs: boolean },
  needLex: boolean,
  needChunks: boolean,
): PreparedIndex {
  const bodyText = input.isWorkspaceLogs ? stripWorkspaceLogEchoLines(input.body) : input.body
  return {
    searchHash: input.searchHash,
    ...(needLex ? { titleTok: tokenizeForIndex(input.title), authorTok: tokenizeForIndex(input.author), bodyTok: tokenizeForIndex(bodyText) } : {}),
    ...(needChunks ? { chunks: chunkDocument(input.title, input.body, { isWorkspaceLogs: input.isWorkspaceLogs }) } : {}),
  }
}

async function buildPreparedAsync(
  input: { title: string; author: string; body: string; searchHash: string; isWorkspaceLogs: boolean },
  needLex: boolean,
  needChunks: boolean,
): Promise<PreparedIndex> {
  const bodyText = input.isWorkspaceLogs ? stripWorkspaceLogEchoLines(input.body) : input.body
  const [titleTok, authorTok, bodyTok] = needLex
    ? await Promise.all([tokenizeForIndexAsync(input.title), tokenizeForIndexAsync(input.author), tokenizeForIndexAsync(bodyText)])
    : [undefined, undefined, undefined]
  return {
    searchHash: input.searchHash,
    ...(needLex ? { titleTok, authorTok, bodyTok } : {}),
    ...(needChunks ? { chunks: chunkDocument(input.title, input.body, { isWorkspaceLogs: input.isWorkspaceLogs }) } : {}),
  }
}

function commitUpsertTx(
  ctx: Ctx,
  dataSource: DataSourceRow,
  doc: DocumentInput,
  vals: ReturnType<typeof validateAndPrepareInputs>,
  prepared: PreparedIndex,
): void {
  const mode = ctx.config.data_source_search.embedding.mode
  ctx.db.tx(() => {
    const current = getDataSource(ctx, dataSource.id)
    if (!current) throw notFound("Data source")
    if (dataSource.generation !== undefined && current.generation !== dataSource.generation)
      throw conflict("The data source's settings changed while it was being updated. Try again.")
    const existing = ctx.db.get<{ id: number; search_hash: string | null; chunks_dirty: number }>(
      "SELECT id, search_hash, chunks_dirty FROM data_source_documents WHERE data_source_id = ? AND doc_id = ?",
      dataSource.id,
      vals.docId,
    )
    const needLex = !existing || existing.search_hash !== vals.searchHash
    const needChunks = mode !== "off" && (needLex || existing.chunks_dirty === 1)
    if ((needLex && prepared.titleTok === undefined) || (needChunks && prepared.chunks === undefined)) {
      throw new RetryIndexPrep()
    }
    const now = nowIso()
    const row = ctx.db.get<{ id: number }>(
      `INSERT INTO data_source_documents (data_source_id, doc_id, title, author, ts, integrity, body, metadata, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(data_source_id, doc_id) DO UPDATE SET title = excluded.title, author = excluded.author, ts = excluded.ts, integrity = excluded.integrity,
         body = excluded.body, metadata = excluded.metadata, updated = excluded.updated
       RETURNING id`,
      dataSource.id,
      vals.docId,
      vals.title,
      vals.author,
      vals.ts ?? now,
      current.integrity === "TAINTED" ? "TAINTED" : (doc.integrity ?? "CLEAN"),
      doc.body,
      JSON.stringify(doc.metadata ?? {}),
      now,
    )!
    syncDocumentSearchIndexInTx(ctx, {
      docRowid: row.id,
      dataSourceId: dataSource.id,
      isWorkspaceLogs: vals.isWorkspaceLogs,
      title: vals.title,
      author: vals.author,
      body: doc.body,
      searchHash: vals.searchHash,
      existingSearchHash: existing?.search_hash ?? null,
      existingChunksDirty: existing?.chunks_dirty ?? 1,
      prepared,
    })
    if (dataSource.kind === "push") ctx.db.run("UPDATE data_sources SET last_sync = ? WHERE id = ?", now, dataSource.id)
    if (!doc.attachments) return
    const previous = ctx.db
      .all<{ sha256: string }>("SELECT sha256 FROM data_source_attachments WHERE data_source_id = ? AND doc_id = ?", dataSource.id, vals.docId)
      .map((r) => r.sha256)
    ctx.db.run("DELETE FROM data_source_attachments WHERE data_source_id = ? AND doc_id = ?", dataSource.id, vals.docId)
    for (const attachment of vals.attachments) {
      ctx.db.run(
        "INSERT INTO data_source_attachments (id, data_source_id, doc_id, filename, mime_type, size_bytes, sha256, blob_path, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        newId("att"),
        dataSource.id,
        vals.docId,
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
}

function prepareUpsert(ctx: Ctx, dataSource: DataSourceRow, doc: DocumentInput) {
  const vals = validateAndPrepareInputs(ctx, dataSource, doc)
  const dir = join(ctx.paths.dataSourceBlobs, dataSource.id)
  if (vals.attachments.length) mkdirSync(dir, { recursive: true, mode: 0o700 })
  for (const attachment of vals.attachments) writeFileSync(join(dir, attachment.sha256), attachment.data, { mode: 0o600 })

  const mode = ctx.config.data_source_search.embedding.mode
  const pre = ctx.db.get<{ search_hash: string | null; chunks_dirty: number }>(
    "SELECT search_hash, chunks_dirty FROM data_source_documents WHERE data_source_id = ? AND doc_id = ?",
    dataSource.id,
    vals.docId,
  )
  const needLex = !pre || pre.search_hash !== vals.searchHash
  const needChunks = mode !== "off" && (needLex || pre!.chunks_dirty === 1)
  return { vals, mode, needLex, needChunks }
}

export function upsertDocument(ctx: Ctx, dataSource: DataSourceRow, doc: DocumentInput): void {
  const { vals, mode, needLex: initialLex, needChunks: initialChunks } = prepareUpsert(ctx, dataSource, doc)
  let needLex = initialLex
  let needChunks = initialChunks
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const prepared = buildPreparedSync({ ...vals, body: doc.body }, needLex, needChunks)
      try {
        commitUpsertTx(ctx, dataSource, doc, vals, prepared)
        return
      } catch (error) {
        if (error instanceof RetryIndexPrep && attempt === 0) {
          needLex = true
          needChunks = mode !== "off"
          continue
        }
        throw error
      }
    }
  } catch (error) {
    dropUnusedBlobs(
      ctx,
      dataSource.id,
      vals.attachments.map((attachment) => attachment.sha256),
    )
    throw error
  }
}

export async function upsertDocumentAsync(ctx: Ctx, dataSource: DataSourceRow, doc: DocumentInput): Promise<void> {
  const { vals, mode, needLex: initialLex, needChunks: initialChunks } = prepareUpsert(ctx, dataSource, doc)
  let needLex = initialLex
  let needChunks = initialChunks
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const prepared = await buildPreparedAsync({ ...vals, body: doc.body }, needLex, needChunks)
      try {
        commitUpsertTx(ctx, dataSource, doc, vals, prepared)
        return
      } catch (error) {
        if (error instanceof RetryIndexPrep && attempt === 0) {
          needLex = true
          needChunks = mode !== "off"
          continue
        }
        throw error
      }
    }
  } catch (error) {
    dropUnusedBlobs(
      ctx,
      dataSource.id,
      vals.attachments.map((attachment) => attachment.sha256),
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

export type SearchHit = Pick<HybridSearchHit, "dataSourceId" | "dataSourceName" | "docId" | "title" | "author" | "ts" | "integrity" | "lines" | "snippet">
export type SearchQuery = HybridSearchQuery

const MAX_SEARCH_WORDS = 16

const searchWords = (q: string) => [...new Set(q.split(/\s+/).filter(Boolean))].slice(0, MAX_SEARCH_WORDS)
const ftsMatch = (tokens: string[]) => tokens.map((token) => `"${token.replaceAll('"', '""')}"`).join(" ")

export function documentFilter(q: string): { filters: string[]; params: string[] } {
  const tokens = searchWords(q)
  if (!tokens.length) return { filters: [], params: [] }
  if (tokens.some((token) => [...token].length < 3)) return likeTokenFilters(tokens)
  return { filters: ["d.id IN (SELECT rowid FROM data_source_search_fts WHERE data_source_search_fts MATCH ?)"], params: [ftsMatch(tokens)] }
}

export function searchDocuments(ctx: Ctx, dataSourceIds: string[], query: SearchQuery): SearchHit[] {
  const lexical = lexicalSearchDocuments(ctx, dataSourceIds, query)
  const { hits } = fuseAndFormatHits(ctx, lexical, null, null, new Set(dataSourceIds))
  return hits.map(({ dataSourceId, dataSourceName, docId, title, author, ts, integrity, lines, snippet }) => ({
    dataSourceId,
    dataSourceName,
    docId,
    title,
    author,
    ts,
    integrity,
    ...(lines ? { lines } : {}),
    snippet,
  }))
}

export const getDocument = (ctx: Ctx, dataSourceId: string, docId: string) =>
  ctx.db.get<DocumentRow>("SELECT * FROM data_source_documents WHERE data_source_id = ? AND doc_id = ?", dataSourceId, docId)
export const attachmentsOf = (ctx: Ctx, dataSourceId: string, docId: string) =>
  ctx.db.all<AttachmentRow>("SELECT * FROM data_source_attachments WHERE data_source_id = ? AND doc_id = ? ORDER BY filename, id", dataSourceId, docId)
