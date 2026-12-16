import type { SearchParams } from "../../shared/api.ts"
import type { Integrity, SearchDegradedReason, SearchDocumentHit, SearchMatchSource, SearchResult, SearchSessionHit } from "../../shared/model.ts"
import type { Ctx } from "../context.ts"
import { nfkcFold } from "../db/index.ts"
import type { SessionRow } from "../db/rows.ts"
import { notFound } from "../errors.ts"
import { memberWorkspaces, readableDataSources } from "./acl.ts"
import type { DataSourceRow } from "./data-sources.ts"
import { blobToVector, dotCosine, effectiveSemanticCutoffs } from "./embedding-presets.ts"
import { computeBlpSafeTerms, computeMatchMode, lexicalSearchDocuments, type LexicalCandidate } from "./hybrid-search.ts"
import { signedInVisitor, type Visitor } from "./search-requests.ts"
import {
  buildIndexedTokenSet,
  clauseMatchesDoc,
  extractLineNumberedSnippets,
  foldedText,
  isCodeLikeToken,
  matchesAllPhrases,
  matchesExclusions,
  matchesFallbackLikeGroups,
  parseSearchQuery,
  type ParsedQuery,
  type QueryBranch,
  type QueryClause,
} from "./search-text.ts"

const RRF_K = 60
const MAX_LEXICAL_HITS = 25
const MAX_SEMANTIC_HITS = 100
const MAX_SEMANTIC_SOURCES = 256
const MAX_SCANNED_CHUNKS = 50_000
const MAX_FRESH_SESSIONS = 100
const MAX_SESSION_SNIPPET = 200
const DEGRADED_ORDER: SearchDegradedReason[] = ["paused", "budget_cap", "downloading_model", "unavailable", "rate_limited", "timeout"]

type Source = { id: string; kind: DataSourceRow["kind"]; name: string; confidentiality: DataSourceRow["confidentiality"]; integrity: Integrity; here: boolean }
type Scope = { workspaces: Map<string, { name: string }>; currentId: string | null; boost: boolean; logs: Source[]; documents: Source[] }
type Doc = {
  docRowid: number
  dataSourceId: string
  docId: string
  title: string
  author: string
  ts: string
  integrity: Integrity
  body: string
  isWorkspaceLogs: boolean
}
type Chunk = { charStart: number; charEnd: number; lineStart: number; lineEnd: number }
type SemanticHit = { doc: Doc; chunk: Chunk }
type Meaning = { hits: SemanticHit[]; evaluated: Set<number> }
type FreshSession = { id: string; doc: Pick<Doc, "title" | "author" | "body" | "isWorkspaceLogs">; exact: boolean }
type LexicalHits = { hits: LexicalCandidate[]; tokens?: Map<number, Set<string>> }
type Found = { logs: LexicalHits; documents: LexicalHits; fresh: FreshSession[] }
type Candidate = {
  id: string
  doc?: Doc
  fresh?: FreshSession
  lexical?: LexicalCandidate
  chunk?: Chunk
  score: number
}

const marks = (list: unknown[]) => list.map(() => "?").join(", ")
const descending = <T extends string | number>(a: T, b: T) => (a === b ? 0 : a > b ? -1 : 1)
const isRelaxed = (hit: LexicalCandidate) => hit.tier === "relaxed"
const contribution = (index: number, weight = 1) => weight / (RRF_K + index + 1)

function split(total: number, reserved: number, first: number, second: number): [number, number] {
  const taken = Math.min(first, Math.max(reserved, total - second))
  return [taken, Math.min(second, total - taken)]
}

function resolveScope(ctx: Ctx, visitor: Visitor, params: SearchParams): Scope {
  signedInVisitor(ctx, visitor)
  const mine = memberWorkspaces(ctx, visitor.userId)
  const only = params.scope === "workspace" ? mine.find((w) => w.id === params.workspace_id) : undefined
  if (params.scope === "workspace" && !only) throw notFound("Workspace")
  const workspaces = only ? [only] : mine
  const currentId = only?.id ?? mine.find((w) => w.id === params.current_workspace_id)?.id ?? null
  const ids = workspaces.map((w) => w.id)
  const enabled = ctx.db.all<{ workspace_id: string; resource_id: string }>(
    `SELECT workspace_id, resource_id FROM workspace_resources WHERE resource_kind = 'data_source' AND workspace_id IN (${marks(ids)})`,
    ...ids,
  )
  const enabledAnywhere = new Set(enabled.map((row) => row.resource_id))
  const enabledHere = new Set(enabled.filter((row) => row.workspace_id === currentId).map((row) => row.resource_id))
  const inOrder = (rows: DataSourceRow[], here: (row: DataSourceRow) => boolean, near: (row: DataSourceRow) => boolean): Source[] => {
    const rank = (row: DataSourceRow) => (here(row) ? 0 : near(row) ? 1 : 2)
    const recency = (row: DataSourceRow) => row.last_sync ?? row.created
    return rows.sort((a, b) => rank(a) - rank(b) || descending(recency(a), recency(b)) || descending(b.id, a.id)).map((row) => ({ ...row, here: here(row) }))
  }
  const logs =
    params.types === "data_sources"
      ? []
      : ctx.db.all<DataSourceRow>(`SELECT * FROM data_sources WHERE kind = 'workspace_logs' AND owner_workspace_id IN (${marks(ids)})`, ...ids)
  const documents = params.types === "sessions" ? [] : readableDataSources(ctx, visitor.userId).filter((row) => !only || enabledHere.has(row.id))
  return {
    workspaces: new Map(workspaces.map((w) => [w.id, w])),
    currentId,
    boost: !only,
    logs: inOrder(
      logs,
      (row) => row.owner_workspace_id === currentId,
      () => true,
    ),
    documents: inOrder(
      documents,
      (row) => enabledHere.has(row.id),
      (row) => enabledAnywhere.has(row.id),
    ),
  }
}

function freshSessions(ctx: Ctx, scope: Scope, parsed: ParsedQuery, positive: string): FreshSession[] {
  const newest = [...scope.workspaces.keys()]
    .flatMap((id) =>
      ctx.db.all<{ id: string; updated: string }>(
        "SELECT id, updated FROM sessions WHERE workspace_id = ? ORDER BY updated DESC, id DESC LIMIT ?",
        id,
        MAX_FRESH_SESSIONS,
      ),
    )
    .sort((a, b) => descending(a.updated, b.updated) || descending(a.id, b.id))
    .slice(0, MAX_FRESH_SESSIONS)
    .map((row) => row.id)
  const ids = [...new Set([positive, ...newest])]
  const rows = ctx.db.all<SessionRow & { log_id: number | null; log_updated: string | null }>(
    `SELECT s.*, d.id AS log_id, d.updated AS log_updated FROM sessions s
     LEFT JOIN data_sources l ON l.owner_workspace_id = s.workspace_id
     LEFT JOIN data_source_documents d ON d.data_source_id = l.id AND d.doc_id = s.id
     WHERE s.id IN (${marks(ids)}) ORDER BY s.updated DESC, s.id DESC`,
    ...ids,
  )
  const found: FreshSession[] = []
  for (const row of rows) {
    if (!scope.workspaces.has(row.workspace_id)) continue
    const exact = row.id === positive
    if (!exact && row.log_updated !== null && row.updated <= row.log_updated) continue
    const opening =
      row.log_id === null && !row.is_scheduled
        ? ctx.db.get<{ payload: string }>(
            "SELECT payload FROM session_events WHERE session_id = ? AND kind IN ('user_msg', 'trigger_msg') ORDER BY seq LIMIT 1",
            row.id,
          )
        : undefined
    const text = opening ? String((JSON.parse(opening.payload) as { text?: unknown }).text ?? "") : (row.schedule_prompt ?? "")
    const doc = { title: row.title, author: row.id, body: text, isWorkspaceLogs: false }
    if (!exact && !matchesEveryWord(doc, parsed)) continue
    if (matchesExclusions(doc, parsed.excludes)) continue
    if (row.log_id !== null && parsed.excludes.length) {
      const log = ctx.db.get<{ body: string }>("SELECT body FROM data_source_documents WHERE id = ?", row.log_id)!
      if (matchesExclusions({ title: "", author: "", body: log.body, isWorkspaceLogs: true }, parsed.excludes)) continue
    }
    found.push({ id: row.id, doc, exact })
  }
  return found
}

function matchesEveryWord(doc: FreshSession["doc"], parsed: ParsedQuery): boolean {
  if (!parsed.clauses.length && !parsed.fallbackLikeGroups.length) return false
  if (!matchesFallbackLikeGroups(doc, parsed.fallbackLikeGroups)) return false
  const tokens = buildIndexedTokenSet(doc)
  const folded = foldedText(doc)
  const hasPartOfWord = (branch: QueryBranch) => [...branch.raw].length >= 3 && folded.includes(nfkcFold(branch.raw))
  return parsed.clauses.every((clause) => clauseMatchesDoc(doc, clause, tokens) || clause.branches.some(hasPartOfWord))
}

function findByWords(ctx: Ctx, scope: Scope, params: SearchParams, parsed: ParsedQuery, positive: string): Found {
  const lookUp = (sources: Source[]): LexicalHits => {
    const { hits, docTokens } = lexicalSearchDocuments(
      ctx,
      sources.map((source) => source.id),
      { q: params.q, limit: MAX_LEXICAL_HITS },
    )
    return { hits, tokens: docTokens }
  }
  return {
    logs: lookUp(scope.logs),
    documents: lookUp(scope.documents),
    fresh: params.types === "data_sources" ? [] : freshSessions(ctx, scope, parsed, positive),
  }
}

const isHash = (text: string) => /^[0-9a-f]{6,64}$/i.test(text) && (/\d/.test(text) || text.length >= 32)
const isUuid = (text: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(text)
const isOpaque = (branch: QueryBranch) => branch.isPhrase || isHash(branch.raw) || isUuid(branch.raw)

function wordsAreEnough(ctx: Ctx, scope: Scope, parsed: ParsedQuery, positive: string, found: Found): boolean {
  if ([...positive].length < 2 || !parsed.clauses.length) return true
  const branches = parsed.clauses.flatMap((clause) => clause.branches)
  if (branches.every(isOpaque) || found.fresh.some((session) => session.exact)) return true
  const strongHit = found.fresh.length > 0 || [...found.logs.hits, ...found.documents.hits].some((hit) => !isRelaxed(hit))
  if (strongHit && branches.every((branch) => isOpaque(branch) || isCodeLikeToken(branch.raw))) return true
  const ids = [...scope.logs, ...scope.documents].map((source) => source.id)
  const isMissing = (clause: QueryClause) =>
    !lexicalSearchDocuments(ctx, ids, { q: "", limit: 1 }, { parsed: { ...parsed, clauses: [clause], excludes: [], fallbackLikeGroups: [] } }).hits.length
  return parsed.clauses.some((clause) => clause.isPhrase && isMissing(clause))
}

function sourcesWithVectors(ctx: Ctx, sources: Source[], modelKey: string): string[] {
  const ready = ctx.db.raw.prepare("SELECT 1 FROM data_source_chunks WHERE data_source_id = ? AND embedding_model = ? AND embedding IS NOT NULL LIMIT 1")
  return sources.filter((source) => ready.get(source.id, modelKey)).map((source) => source.id)
}

type ChunkRow = { doc_rowid: number; char_start: number; char_end: number; line_start: number; line_end: number; embedding: Buffer }

class ChunkPool {
  readonly evaluated = new Set<number>()
  readonly best = new Map<number, { cosine: number; chunk: Chunk }>()
  mismatched = false
  private readonly cursors: { rows: IterableIterator<ChunkRow>; head: ChunkRow }[] = []
  private readonly query: Float32Array
  private turn = 0

  constructor(ctx: Ctx, sourceIds: string[], modelKey: string, query: Float32Array) {
    this.query = query
    for (const id of sourceIds) {
      const rows = ctx.db.raw
        .prepare(
          `SELECT d.id AS doc_rowid, c.char_start, c.char_end, c.line_start, c.line_end, c.embedding
           FROM data_source_documents d CROSS JOIN data_source_chunks c ON c.doc_rowid = d.id
           WHERE d.data_source_id = ? AND d.chunks_dirty = 0 AND c.embedding_model = ? AND c.embedding IS NOT NULL
           ORDER BY d.ts DESC, d.id DESC`,
        )
        .iterate(id, modelKey) as IterableIterator<ChunkRow>
      const first = rows.next()
      if (!first.done) this.cursors.push({ rows, head: first.value })
    }
  }

  get unread(): boolean {
    return this.cursors.length > 0
  }

  scan(budget: number): number {
    let used = 0
    while (used < budget && this.cursors.length) {
      this.turn %= this.cursors.length
      const cursor = this.cursors[this.turn]!
      const docRowid = cursor.head.doc_rowid
      let done = false
      let comparable = true
      while (!done && cursor.head.doc_rowid === docRowid) {
        if (used >= budget) return used
        comparable = this.weigh(cursor.head) && comparable
        used++
        const next = cursor.rows.next()
        if (next.done) done = true
        else cursor.head = next.value
      }
      if (comparable) this.evaluated.add(docRowid)
      if (done) this.cursors.splice(this.turn, 1)
      else this.turn++
    }
    return used
  }

  private weigh(row: ChunkRow): boolean {
    if (row.embedding.byteLength !== this.query.byteLength) {
      this.mismatched = true
      return false
    }
    const cosine = dotCosine(this.query, blobToVector(row.embedding))
    if (cosine > (this.best.get(row.doc_rowid)?.cosine ?? -Infinity)) {
      const chunk = { charStart: row.char_start, charEnd: row.char_end, lineStart: row.line_start, lineEnd: row.line_end }
      this.best.set(row.doc_rowid, { cosine, chunk })
    }
    return true
  }

  close(): void {
    for (const cursor of this.cursors) cursor.rows.return?.()
  }
}

function closest(ctx: Ctx, pool: ChunkPool, parsed: ParsedQuery): SemanticHit[] {
  const { minCosine, relativeDrop } = effectiveSemanticCutoffs(ctx.config.data_source_search.embedding)
  const ranked = [...pool.best].filter(([, { cosine }]) => cosine >= minCosine).sort(([, a], [, b]) => b.cosine - a.cosine)
  const hits: SemanticHit[] = []
  let cutoff = minCosine
  for (let from = 0; from < ranked.length; from += 64) {
    const batch = ranked.slice(from, from + 64)
    const docs = new Map(
      ctx.db
        .all<Omit<Doc, "isWorkspaceLogs"> & { kind: string }>(
          `SELECT d.id AS docRowid, d.data_source_id AS dataSourceId, d.doc_id AS docId, d.title, d.author, d.ts, d.integrity, d.body, s.kind
           FROM data_source_documents d JOIN data_sources s ON s.id = d.data_source_id WHERE d.id IN (${marks(batch)})`,
          ...batch.map(([id]) => id),
        )
        .map((row) => [row.docRowid, { ...row, isWorkspaceLogs: row.kind === "workspace_logs" }]),
    )
    for (const [id, { cosine, chunk }] of batch) {
      if (cosine < cutoff || hits.length >= MAX_SEMANTIC_HITS) return hits
      const doc = docs.get(id)!
      if (matchesExclusions(doc, parsed.excludes) || !matchesAllPhrases(doc, parsed.clauses)) continue
      if (!hits.length) cutoff = Math.max(minCosine, cosine - relativeDrop)
      hits.push({ doc, chunk })
    }
  }
  return hits
}

function findByMeaning(ctx: Ctx, scope: Scope, modelKey: string, query: Float32Array, parsed: ParsedQuery) {
  const logIds = sourcesWithVectors(ctx, scope.logs, modelKey)
  const documentIds = sourcesWithVectors(ctx, scope.documents, modelKey)
  const [logCount, documentCount] = split(MAX_SEMANTIC_SOURCES, MAX_SEMANTIC_SOURCES / 2, logIds.length, documentIds.length)
  const logs = new ChunkPool(ctx, logIds.slice(0, logCount), modelKey, query)
  const documents = new ChunkPool(ctx, documentIds.slice(0, documentCount), modelKey, query)
  let scanCapped = logIds.length > logCount || documentIds.length > documentCount
  try {
    const share = logs.unread && documents.unread ? MAX_SCANNED_CHUNKS / 2 : MAX_SCANNED_CHUNKS
    let left = MAX_SCANNED_CHUNKS
    for (const pool of [logs, documents]) left -= pool.scan(share)
    for (const pool of [logs, documents]) left -= pool.scan(left)
    scanCapped ||= logs.unread || documents.unread
  } finally {
    logs.close()
    documents.close()
  }
  if (logs.mismatched || documents.mismatched) ctx.embeddings.resetMismatchedDimensionChunks(query.byteLength)
  const meaning = (pool: ChunkPool): Meaning => ({ hits: closest(ctx, pool, parsed), evaluated: pool.evaluated })
  return { logs: meaning(logs), documents: meaning(documents), scanCapped }
}

function fuse(lexical: LexicalCandidate[], semantic: SemanticHit[], fresh: FreshSession[], keyOf: (doc: Doc) => string): Candidate[] {
  const found = new Map<string, Candidate>()
  const at = (id: string): Candidate => {
    const candidate = found.get(id) ?? { id, score: 0 }
    found.set(id, candidate)
    return candidate
  }
  lexical.forEach((hit, i) => {
    const candidate = at(keyOf(hit))
    candidate.doc = hit
    candidate.lexical = hit
    candidate.score += contribution(i, isRelaxed(hit) && semantic.length ? 0.05 : 1)
  })
  semantic.forEach(({ doc, chunk }, i) => {
    const candidate = at(keyOf(doc))
    candidate.doc = doc
    candidate.chunk = chunk
    candidate.score += contribution(i)
  })
  const own = fresh.filter((session) => !found.has(session.id))
  own.forEach((session, i) => {
    at(session.id).fresh = session
    at(session.id).score += contribution(i)
  })
  return [...found.values()]
}

function notRuledOut(ctx: Ctx, meaning: Meaning, modelKey: string): (hit: LexicalCandidate) => boolean {
  const close = new Set(meaning.hits.map((hit) => hit.doc.docRowid))
  const unfinished = ctx.db.raw.prepare("SELECT 1 FROM data_source_chunks WHERE doc_rowid = ? AND (embedding IS NULL OR embedding_model != ?) LIMIT 1")
  return (hit) => !isRelaxed(hit) || close.has(hit.docRowid) || !meaning.evaluated.has(hit.docRowid) || !!unfinished.get(hit.docRowid, modelKey)
}

function matchSource(candidate: Candidate): SearchMatchSource {
  if (candidate.lexical && candidate.chunk) return "hybrid"
  return candidate.chunk ? "semantic" : candidate.lexical ? "lexical" : "live_session"
}

function snippetOf(doc: Doc, chunk: Chunk | undefined, parsed: ParsedQuery) {
  const { snippet, lines, fromMatch } = extractLineNumberedSnippets(doc.body, parsed.rawHighlights, {
    isWorkspaceLogs: doc.isWorkspaceLogs,
    winningChunk: chunk,
    plain: true,
  })
  const [start, end] = fromMatch && lines ? lines.split("-").map(Number) : []
  return { snippet, fromMatch, start: start ?? null, end: end ?? null }
}

function clip(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}…`
}

export async function paletteSearch(ctx: Ctx, visitor: Visitor, params: SearchParams, signal: AbortSignal): Promise<SearchResult> {
  let scope = resolveScope(ctx, visitor, params)
  const parsed = parseSearchQuery(params.q)
  const positive = parsed.positiveQueryText.replace(/\s+/g, " ")
  const found = findByWords(ctx, scope, params, parsed, positive)

  const { embeddings } = ctx
  const { mode } = ctx.config.data_source_search.embedding
  const modelKey = mode === "off" ? null : embeddings.modelKey()
  const bypassed = !modelKey || wordsAreEnough(ctx, scope, parsed, positive, found)
  let failure: SearchDegradedReason | null = null
  let vector: Float32Array | null = null
  if (!bypassed && sourcesWithVectors(ctx, [...scope.logs, ...scope.documents], modelKey).length) {
    const embedded = await embeddings.embedPaletteQuery(positive, visitor.userId, signal)
    signal.throwIfAborted()
    scope = resolveScope(ctx, visitor, params)
    if ("vector" in embedded) vector = embedded.vector
    else failure = embedded.failure
  }

  const semantic = modelKey && vector && findByMeaning(ctx, scope, modelKey, vector, parsed)
  const closeLogs = semantic ? semantic.logs.hits : []
  const closeDocuments = semantic ? semantic.documents.hits : []

  const byId = new Map([...scope.logs, ...scope.documents].map((source) => [source.id, source]))
  const stored = ctx.db.raw.prepare("SELECT 1 FROM data_source_documents WHERE id = ?")
  const live = (hits: LexicalCandidate[]) => hits.filter((hit) => byId.has(hit.dataSourceId) && stored.get(hit.docRowid))
  let logWords = live(found.logs.hits)
  let documentWords = live(found.documents.hits)
  const sessions = new Map(
    ctx.db
      .all<SessionRow>(
        `SELECT * FROM sessions WHERE workspace_id IN (${marks([...scope.workspaces.keys()])}) AND id IN (SELECT value FROM json_each(?))`,
        ...scope.workspaces.keys(),
        JSON.stringify([...logWords.map((hit) => hit.docId), ...closeLogs.map((hit) => hit.doc.docId), ...found.fresh.map((s) => s.id)]),
      )
      .map((row) => [row.id, row]),
  )
  const fresh = found.fresh.filter((session) => sessions.has(session.id))

  if (fresh.length) logWords = logWords.filter((hit) => !isRelaxed(hit))
  if (semantic && closeLogs.length + closeDocuments.length) {
    logWords = logWords.filter(notRuledOut(ctx, semantic.logs, modelKey))
    documentWords = documentWords.filter(notRuledOut(ctx, semantic.documents, modelKey))
  } else if (params.types === "all") {
    const strongLogs = fresh.length > 0 || logWords.some((hit) => !isRelaxed(hit))
    const strongDocuments = documentWords.some((hit) => !isRelaxed(hit))
    if (strongDocuments) logWords = logWords.filter((hit) => !isRelaxed(hit))
    if (strongLogs) documentWords = documentWords.filter((hit) => !isRelaxed(hit))
  }

  const sessionHits = fuse(logWords, closeLogs, fresh, (doc) => doc.docId).filter((hit) => sessions.has(hit.id))
  for (const hit of sessionHits) {
    const row = sessions.get(hit.id)!
    if (row.is_scheduled) hit.score *= 0.75
    if (scope.boost && row.workspace_id === scope.currentId) hit.score *= 1.04
    if (fresh.some((session) => session.exact && session.id === hit.id)) hit.score = 1
  }
  sessionHits.sort((a, b) => b.score - a.score || descending(sessions.get(a.id)!.updated, sessions.get(b.id)!.updated) || descending(a.id, b.id))

  const documentHits = fuse(documentWords, closeDocuments, [], (doc) => String(doc.docRowid))
  for (const hit of documentHits) if (scope.boost && byId.get(hit.doc!.dataSourceId)!.here) hit.score *= 1.04
  documentHits.sort((a, b) => b.score - a.score || descending(a.doc!.ts, b.doc!.ts) || descending(a.doc!.docRowid, b.doc!.docRowid))

  const limit = params.limit ?? (params.types === "all" ? 10 : 20)
  const [sessionSlots, documentSlots] = split(limit, Math.ceil(limit / 2), sessionHits.length, documentHits.length)
  const shownSessions = sessionHits.slice(0, sessionSlots)
  const shownDocuments = documentHits.slice(0, documentSlots)
  const shown = [...shownSessions, ...shownDocuments]
  const matches = shown.map(({ doc, fresh: session, lexical, chunk }) => ({
    ...(doc ?? { ...session!.doc, docRowid: 0 }),
    fromLexical: !!lexical || !!session,
    fromSemantic: !!chunk,
    lexicalTier: session ? ("strict" as const) : lexical?.tier,
    matchedByTrigram: lexical?.matchedByTrigram,
  }))
  const terms = [...parsed.clauses.map((clause) => clause.display), ...parsed.fallbackLikeGroups.map((group) => group.join(" OR "))]
  const { matchedTerms, unmatchedTerms } = matches.some((match) => match.lexicalTier === "strict")
    ? { matchedTerms: terms, unmatchedTerms: [] }
    : computeBlpSafeTerms(parsed, matches, new Map([...(found.logs.tokens ?? []), ...(found.documents.tokens ?? [])]))

  return {
    scope: params.scope,
    workspaceId: params.workspace_id ?? null,
    types: params.types,
    sessions: shownSessions.map((hit) => sessionResult(ctx, hit, sessions.get(hit.id)!, scope, parsed)),
    documents: shownDocuments.map((hit) => documentResult(ctx, hit, byId.get(hit.doc!.dataSourceId)!, parsed)),
    sessionsHasMore: sessionHits.length > shownSessions.length,
    documentsHasMore: documentHits.length > shownDocuments.length,
    matchMode: computeMatchMode(matches),
    matchedTerms,
    unmatchedTerms,
    searchMode: semantic ? "hybrid" : "lexical_only",
    degradedReason: byId.size ? degradedReason(ctx, !!semantic, bypassed, failure) : null,
    scanCapped: !!semantic && semantic.scanCapped,
  }
}

function sessionResult(ctx: Ctx, hit: Candidate, row: SessionRow, scope: Scope, parsed: ParsedQuery): SearchSessionHit {
  const found = hit.doc && snippetOf(hit.doc, hit.chunk, parsed)
  return {
    sessionId: row.id,
    workspaceId: row.workspace_id,
    workspaceName: scope.workspaces.get(row.workspace_id)!.name,
    title: row.title,
    status: row.status,
    mode: row.mode,
    isScheduled: !!row.is_scheduled,
    activeBackgroundCount: ctx.db.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM subagent_runs WHERE session_id = ? AND execution_mode = 'background' AND status = 'running'",
      row.id,
    )!.n,
    updated: row.updated,
    matchSource: matchSource(hit),
    snippet: found?.fromMatch ? clip(found.snippet, MAX_SESSION_SNIPPET) : null,
  }
}

function documentResult(ctx: Ctx, hit: Candidate, source: Source, parsed: ParsedQuery): SearchDocumentHit {
  const doc = hit.doc!
  const found = snippetOf(doc, hit.chunk, parsed)
  return {
    dataSourceId: source.id,
    dataSourceName: source.name,
    dataSourceKind: source.kind,
    confidentiality: source.confidentiality,
    integrity: source.integrity === "TAINTED" ? "TAINTED" : doc.integrity,
    docId: doc.docId,
    title: doc.title,
    author: doc.author,
    ts: doc.ts,
    hitStartLine: found.start,
    hitEndLine: found.end,
    attachmentCount: ctx.db.get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM data_source_attachments WHERE data_source_id = ? AND doc_id = ?",
      source.id,
      doc.docId,
    )!.n,
    matchSource: matchSource(hit),
    snippet: found.snippet,
  }
}

function degradedReason(ctx: Ctx, hybrid: boolean, bypassed: boolean, failure: SearchDegradedReason | null): SearchDegradedReason | null {
  const { embeddings } = ctx
  if (ctx.config.data_source_search.embedding.mode === "off" || (!hybrid && bypassed)) return embeddings.hasWordBacklog() ? "backfilling" : null
  if (!hybrid) {
    const gate = embeddings.paletteGate()
    const reason = DEGRADED_ORDER.find((candidate) => candidate === gate || candidate === failure)
    if (reason) return reason
  }
  return embeddings.hasWordBacklog() || embeddings.hasMeaningBacklog() ? "backfilling" : null
}
