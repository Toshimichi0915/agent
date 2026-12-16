import type { Integrity, SearchMatchMode } from "../../shared/model.ts"
import type { Ctx } from "../context.ts"
import { fold, nfkcFold, sameFold } from "../db/index.ts"
import { invalid } from "../errors.ts"
import { blobToVector, canonicalEmbeddingModelKey, dotCosine, effectiveSemanticCutoffs } from "./embedding-presets.ts"
import {
  branchMatchesDoc,
  branchToFts,
  buildIndexedTokenSet,
  buildLineStarts,
  buildTermsFtsMatch,
  clauseMatchesDoc,
  extractLineNumberedSnippets,
  ftsQuote,
  GENERIC_BOILERPLATE_TERMS,
  matchesAllPhrases,
  matchesExclusions,
  matchesFallbackLikeGroups,
  normalizeSearchBound,
  parseSearchQuery,
  stripWorkspaceLogEchoLines,
  type ParsedQuery,
  type QueryBranch,
  type QueryClause,
} from "./search-text.ts"

export type SearchQuery = {
  q: string
  author?: string
  since?: string
  until?: string
  limit?: number
}

export type SearchHit = {
  docRowid: number
  dataSourceId: string
  dataSourceName: string
  docId: string
  title: string
  author: string
  ts: string
  integrity: Integrity
  lines?: string
  snippet: string
  isWorkspaceLogs: boolean
  body: string
  fromLexical: boolean
  fromSemantic: boolean
  lexicalTier?: "strict" | "partial" | "relaxed" | "like"
  matchedByTrigram?: boolean
  bodyScrubbed?: boolean
}

export type LexicalSearchResult = {
  parsed: ParsedQuery
  hits: LexicalCandidate[]
  tier: "strict" | "partial" | "relaxed" | "like" | "none"
  strongSignal: boolean
  author?: string
  since?: string
  until?: string
  limit: number
  docTokens?: Map<number, Set<string>>
}

export type LexicalCandidate = {
  docRowid: number
  dataSourceId: string
  dataSourceName: string
  docId: string
  title: string
  author: string
  ts: string
  integrity: Integrity
  body: string
  isWorkspaceLogs: boolean
  isScheduled: boolean
  score: number
  matchedClauses: number
  tier: "strict" | "partial" | "relaxed" | "like"
  matchedByTrigram?: boolean
}

type RawDocRow = {
  id: number
  data_source_id: string
  data_source_name: string
  kind: string
  doc_id: string
  title: string
  author: string
  ts: string
  integrity: Integrity
  body: string
  scheduled: number
  rank?: number
}

const HIGH_DF_MIN_DOCS = 20
const HIGH_DF_RATIO = 0.5
const SEMANTIC_SCAN_CAP = 50_000
const RRF_K = 60

export function normalizeFilters(query: SearchQuery): { author?: string; since?: string; until?: string; limit: number } {
  const rawLimit = Number.isFinite(query.limit) ? Math.trunc(query.limit!) : 20
  const limit = Math.min(Math.max(rawLimit, 1), 100)
  let author: string | undefined
  if (query.author !== undefined) {
    if (query.author.includes("\0")) throw invalid("author can't contain NUL characters.")
    if (Buffer.byteLength(query.author) > 200) throw invalid("author can be up to 200 bytes.")
    const trimmed = query.author.trim()
    if (trimmed) author = trimmed
  }
  const since = query.since?.trim() ? normalizeSearchBound("since", query.since) : undefined
  const until = query.until?.trim() ? normalizeSearchBound("until", query.until) : undefined
  if (since && until && since > until) throw invalid("since must not be after until.")
  return { author, since, until, limit }
}

function buildMetadataSql(dataSourceIds: string[], filters: { author?: string; since?: string; until?: string }): { where: string; params: string[] } {
  const clauses = [`d.data_source_id IN (${dataSourceIds.map(() => "?").join(", ")})`]
  const params: string[] = [...dataSourceIds]
  if (filters.author) {
    clauses.push("nfkc_fold(d.author) = nfkc_fold(?)")
    params.push(filters.author)
  }
  if (filters.since || filters.until) {
    clauses.push("d.ts > ''")
    if (filters.since) {
      clauses.push("d.ts >= ?")
      params.push(filters.since)
    }
    if (filters.until) {
      clauses.push("d.ts <= ?")
      params.push(filters.until)
    }
  }
  return { where: clauses.join(" AND "), params }
}

const foldsBeyondAscii = (token: string) => /\P{ASCII}/u.test(token) && token.toLowerCase() !== token.toUpperCase()
const likePattern = (token: string) => `%${token.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`

function spellings(token: string): string[] {
  const [first, second] = [...token]
  const heads = sameFold(first!)
  return (second === undefined ? heads : heads.flatMap((head) => sameFold(second).map((next) => head + next))).map(likePattern)
}

export function likeTokenFilters(tokens: string[]): { filters: string[]; params: string[] } {
  const filters: string[] = []
  const params: string[] = []
  for (const token of tokens) {
    const folded = foldsBeyondAscii(token)
    const patterns = folded ? spellings(token) : [likePattern(token)]
    const like = (col: string) => `(${patterns.map(() => `${col} LIKE ? ESCAPE '\\'`).join(" OR ")})`
    const contains = (col: string) => (folded ? `(${like(col)} AND instr(fold(${col}), fold(?)) > 0)` : like(col))
    filters.push(`(${contains("d.title")} OR ${contains("d.author")} OR ${contains("d.body")})`)
    params.push(
      ...Array<string[]>(3)
        .fill(folded ? [...patterns, token] : patterns)
        .flat(),
    )
  }
  return { filters, params }
}

const isCjkChar = (ch: string) => /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(ch)

function isGenericBranch(branch: QueryBranch): boolean {
  return !branch.isPhrase && !branch.literalOnly && branch.tokens.length > 0 && branch.tokens.every((t) => GENERIC_BOILERPLATE_TERMS.has(t))
}

function perSourceFilteredCounts(ctx: Ctx, where: string, params: string[]): Map<string, number> {
  const rows = ctx.db.all<{ data_source_id: string; n: number }>(
    `SELECT d.data_source_id, COUNT(*) AS n FROM data_source_documents d WHERE ${where} GROUP BY d.data_source_id`,
    ...params,
  )
  return new Map(rows.map((r) => [r.data_source_id, r.n]))
}

function branchPerSourceDf(ctx: Ctx, branch: QueryBranch, where: string, params: string[]): Map<string, number> | null {
  if (branch.literalOnly) return null
  if (branch.isPhrase) {
    const raw = branch.raw.trim()
    if ([...raw].length < 3) return null
    const rows = ctx.db.all<{ data_source_id: string; n: number }>(
      `SELECT d.data_source_id, COUNT(*) AS n
       FROM data_source_search_fts f
       JOIN data_source_documents d ON d.id = f.rowid
       WHERE data_source_search_fts MATCH ? AND ${where}
       GROUP BY d.data_source_id`,
      ftsQuote(raw),
      ...params,
    )
    return new Map(rows.map((r) => [r.data_source_id, r.n]))
  }
  const match = branchToFts(branch)
  if (!match) return null
  const rows = ctx.db.all<{ data_source_id: string; n: number }>(
    `SELECT d.data_source_id, COUNT(*) AS n
     FROM data_source_terms_fts f
     JOIN data_source_documents d ON d.id = f.rowid
     WHERE data_source_terms_fts MATCH ? AND ${where}
     GROUP BY d.data_source_id`,
    match,
    ...params,
  )
  return new Map(rows.map((r) => [r.data_source_id, r.n]))
}

function isHighDfBranch(dfMap: Map<string, number> | null, dataSourceId: string, totals: Map<string, number>): boolean {
  if (!dfMap) return false
  const total = totals.get(dataSourceId) ?? 0
  if (total < HIGH_DF_MIN_DOCS) return false
  const df = dfMap.get(dataSourceId) ?? 0
  return df / total > HIGH_DF_RATIO
}

function adjustBm25(rank: number, isScheduled: boolean): number {
  const mag = Math.abs(rank)
  return isScheduled ? mag * 0.55 : mag
}

function toCandidate(row: RawDocRow, tier: LexicalCandidate["tier"], matchedClauses: number): LexicalCandidate {
  const isWorkspaceLogs = row.kind === "workspace_logs"
  const isScheduled = isWorkspaceLogs && row.scheduled === 1
  return {
    docRowid: row.id,
    dataSourceId: row.data_source_id,
    dataSourceName: row.data_source_name,
    docId: row.doc_id,
    title: row.title,
    author: row.author,
    ts: row.ts,
    integrity: row.integrity,
    body: row.body,
    isWorkspaceLogs,
    isScheduled,
    score: row.rank !== undefined ? adjustBm25(row.rank, isScheduled) : 0,
    matchedClauses,
    tier,
  }
}

const compareTsDesc = (a: string, b: string) => (a === b ? 0 : b > a ? 1 : -1)

function sortLexical(candidates: LexicalCandidate[]): LexicalCandidate[] {
  return candidates.sort((a, b) => b.matchedClauses - a.matchedClauses || b.score - a.score || compareTsDesc(a.ts, b.ts) || b.docRowid - a.docRowid)
}

function queryTermsFts(ctx: Ctx, ftsMatch: string, where: string, params: string[], fetchLimit: number): RawDocRow[] {
  if (!ftsMatch) return []
  return ctx.db.all<RawDocRow>(
    `SELECT d.id, d.data_source_id, s.name AS data_source_name, s.kind, d.doc_id, d.title, d.author, d.ts, d.integrity, d.body,
            CASE WHEN s.kind = 'workspace_logs' AND json_extract(d.metadata, '$.scheduled') = 1 THEN 1 ELSE 0 END AS scheduled,
            bm25(data_source_terms_fts, 5.0, 2.0, 1.0) AS rank
     FROM data_source_terms_fts
     JOIN data_source_documents d ON d.id = data_source_terms_fts.rowid
     JOIN data_sources s ON s.id = d.data_source_id
     WHERE data_source_terms_fts MATCH ? AND ${where}
     ORDER BY (bm25(data_source_terms_fts, 5.0, 2.0, 1.0) * CASE WHEN s.kind = 'workspace_logs' AND json_extract(d.metadata, '$.scheduled') = 1 THEN 0.55 ELSE 1.0 END) ASC, d.ts DESC, d.id DESC
     LIMIT ?`,
    ftsMatch,
    ...params,
    fetchLimit,
  )
}

function queryTokensInDocs(ctx: Ctx, clauses: QueryClause[], docRowids: number[]): Map<number, Set<string>> {
  const found = new Map(docRowids.map((id) => [id, new Set<string>()]))
  const branches = clauses.flatMap((clause) => clause.branches).filter((branch) => !branch.isPhrase && !branch.literalOnly)
  for (const token of new Set(branches.flatMap((branch) => [...branch.tokens, ...(branch.codeSubparts ?? [])]))) {
    const rows = ctx.db.all<{ id: number }>(
      "SELECT rowid AS id FROM data_source_terms_fts WHERE data_source_terms_fts MATCH ? AND rowid IN (SELECT value FROM json_each(?))",
      ftsQuote(token),
      JSON.stringify(docRowids),
    )
    for (const { id } of rows) found.get(id)!.add(token)
  }
  return found
}

function queryTrigramFts(ctx: Ctx, trigramMatch: string, where: string, params: string[], fetchLimit: number): RawDocRow[] {
  if (!trigramMatch) return []
  return ctx.db.all<RawDocRow>(
    `SELECT d.id, d.data_source_id, s.name AS data_source_name, s.kind, d.doc_id, d.title, d.author, d.ts, d.integrity, d.body,
            CASE WHEN s.kind = 'workspace_logs' AND json_extract(d.metadata, '$.scheduled') = 1 THEN 1 ELSE 0 END AS scheduled,
            bm25(data_source_search_fts, 4.0, 1.5, 1.0) AS rank
     FROM data_source_search_fts
     JOIN data_source_documents d ON d.id = data_source_search_fts.rowid
     JOIN data_sources s ON s.id = d.data_source_id
     WHERE data_source_search_fts MATCH ? AND ${where}
     ORDER BY (bm25(data_source_search_fts, 4.0, 1.5, 1.0) * CASE WHEN s.kind = 'workspace_logs' AND json_extract(d.metadata, '$.scheduled') = 1 THEN 0.55 ELSE 1.0 END) ASC, d.ts DESC, d.id DESC
     LIMIT ?`,
    trigramMatch,
    ...params,
    fetchLimit,
  )
}

function trigramMatchForClauses(clauses: QueryClause[]): string | null {
  if (!clauses.length) return null
  const parts: string[] = []
  for (const clause of clauses) {
    const branches: string[] = []
    for (const branch of clause.branches) {
      const raw = branch.raw.trim()
      if ([...raw].length < 3) return null
      branches.push(ftsQuote(raw))
    }
    if (!branches.length) return null
    parts.push(branches.length === 1 ? branches[0]! : `(${branches.join(" OR ")})`)
  }
  return parts.join(" AND ")
}

function filterValid(rows: RawDocRow[], parsed: ParsedQuery, verifyPhrases: boolean): RawDocRow[] {
  return rows.filter((row) => {
    const doc = { title: row.title, author: row.author, body: row.body, isWorkspaceLogs: row.kind === "workspace_logs" }
    if (matchesExclusions(doc, parsed.excludes)) return false
    if (verifyPhrases && !matchesAllPhrases(doc, parsed.clauses)) return false
    if (verifyPhrases && !matchesFallbackLikeGroups(doc, parsed.fallbackLikeGroups)) return false
    return true
  })
}

function queryLikeGroups(ctx: Ctx, groups: string[][], where: string, params: string[], fetchLimit: number): RawDocRow[] {
  if (!groups.length) return []
  const groupSql: string[] = []
  const groupParams: string[] = []
  for (const group of groups) {
    const { filters, params: gp } = likeTokenFilters(group)
    if (!filters.length) continue
    groupSql.push(`(${filters.join(" OR ")})`)
    groupParams.push(...gp)
  }
  if (!groupSql.length) return []
  return ctx.db.all<RawDocRow>(
    `SELECT d.id, d.data_source_id, s.name AS data_source_name, s.kind, d.doc_id, d.title, d.author, d.ts, d.integrity, d.body,
            CASE WHEN s.kind = 'workspace_logs' AND json_extract(d.metadata, '$.scheduled') = 1 THEN 1 ELSE 0 END AS scheduled
     FROM data_source_documents d
     JOIN data_sources s ON s.id = d.data_source_id
     WHERE ${where} AND ${groupSql.join(" AND ")}
     ORDER BY d.ts DESC, d.id DESC
     LIMIT ?`,
    ...params,
    ...groupParams,
    fetchLimit,
  )
}

function runLikeFallback(ctx: Ctx, groups: string[][], parsed: ParsedQuery, where: string, params: string[], fetchLimit: number): LexicalCandidate[] {
  const rows = queryLikeGroups(ctx, groups, where, params, fetchLimit)
  return rows
    .filter((row) => {
      const isLogs = row.kind === "workspace_logs"
      const doc = { title: row.title, author: row.author, body: row.body, isWorkspaceLogs: isLogs }
      if (matchesExclusions(doc, parsed.excludes)) return false
      if (isLogs) {
        const cleanHay = fold(`${row.title}\n${row.author}\n${stripWorkspaceLogEchoLines(row.body)}`)
        if (!groups.every((g) => g.some((t) => cleanHay.includes(fold(t))))) return false
      }
      return true
    })
    .map((row) => toCandidate(row, "like", groups.length))
}

export function lexicalSearchDocuments(
  ctx: Ctx,
  dataSourceIds: string[],
  query: SearchQuery,
  opts: { rejectEmpty?: boolean; parsed?: ParsedQuery } = {},
): LexicalSearchResult {
  const filters = normalizeFilters(query)
  const parsed = opts.parsed ?? parseSearchQuery(query.q, { rejectEmpty: opts.rejectEmpty })
  if (!dataSourceIds.length || (!parsed.clauses.length && !parsed.fallbackLikeGroups.length)) {
    return { parsed, hits: [], tier: "none", strongSignal: false, ...filters }
  }

  const { where, params } = buildMetadataSql(dataSourceIds, filters)
  const fetchLimit = Math.min(200, Math.max(filters.limit * 4, 60))

  if (!parsed.clauses.length) {
    const likeHits = runLikeFallback(ctx, parsed.fallbackLikeGroups, parsed, where, params, fetchLimit)
    return {
      parsed,
      hits: likeHits.slice(0, filters.limit),
      tier: likeHits.length ? "like" : "none",
      strongSignal: likeHits.length > 0,
      ...filters,
    }
  }

  let sourceTotals: Map<string, number> | null = null
  const branchDfs = new Map<string, Map<string, number> | null>()
  const getTotals = () => (sourceTotals ??= perSourceFilteredCounts(ctx, where, params))
  const getBranchDf = (ci: number, bi: number) => {
    const key = `${ci}:${bi}`
    if (!branchDfs.has(key)) {
      branchDfs.set(key, branchPerSourceDf(ctx, parsed.clauses[ci]!.branches[bi]!, where, params))
    }
    return branchDfs.get(key)!
  }

  const allPurePhraseTrigram = parsed.clauses.every((c) => c.isPhrase && c.branches.every((b) => [...b.raw.trim()].length >= 3)) && parsed.clauses.length > 0
  let tier1Rows: RawDocRow[]
  if (allPurePhraseTrigram) {
    const tri = trigramMatchForClauses(parsed.clauses)!
    tier1Rows = filterValid(queryTrigramFts(ctx, tri, where, params, fetchLimit), parsed, true)
  } else {
    const ftsAnd = buildTermsFtsMatch(parsed.clauses, "AND")
    tier1Rows = filterValid(queryTermsFts(ctx, ftsAnd, where, params, fetchLimit), parsed, true)
  }

  const literalBranchTerms = [...new Set(parsed.clauses.flatMap((c) => c.branches.filter((b) => b.literalOnly).map((b) => b.raw)))]
  if (literalBranchTerms.length > 0) {
    const seenIds = new Set(tier1Rows.map((r) => r.id))
    const extraRows = queryLikeGroups(ctx, [literalBranchTerms, ...parsed.fallbackLikeGroups], where, params, fetchLimit).filter((row) => {
      if (seenIds.has(row.id)) return false
      const doc = { title: row.title, author: row.author, body: row.body, isWorkspaceLogs: row.kind === "workspace_logs" }
      if (matchesExclusions(doc, parsed.excludes)) return false
      if (!matchesFallbackLikeGroups(doc, parsed.fallbackLikeGroups)) return false
      const tokSet = buildIndexedTokenSet(doc)
      return parsed.clauses.every((c) => clauseMatchesDoc(doc, c, tokSet))
    })
    if (extraRows.length > 0) tier1Rows = [...tier1Rows, ...extraRows]
  }

  if (tier1Rows.length > 0) {
    const candidates = sortLexical(tier1Rows.map((r) => toCandidate(r, "strict", parsed.clauses.length)))
    const topSlice = candidates.slice(0, filters.limit)
    let strongSignal =
      parsed.clauses.length + parsed.fallbackLikeGroups.length >= 2 ||
      parsed.clauses.some((c) => c.isPhrase || c.branches.some((b) => b.isPhrase || b.literalOnly) || c.isCodeLike)
    if (!strongSignal && parsed.clauses.length === 1) {
      const only = parsed.clauses[0]!
      if (only.branches.every((b) => !isGenericBranch(b))) {
        const totals = getTotals()
        const presentSources = new Set(topSlice.map((h) => h.dataSourceId))
        strongSignal = ![...presentSources].some((dsId) => only.branches.some((_, bi) => isHighDfBranch(getBranchDf(0, bi), dsId, totals)))
      }
    }
    return { parsed, hits: candidates, tier: "strict", strongSignal, ...filters }
  }

  const trigramMatch = parsed.clauses.length <= 2 || parsed.clauses.some((c) => c.isCodeLike) ? trigramMatchForClauses(parsed.clauses) : null
  if (trigramMatch && !allPurePhraseTrigram) {
    const triRows = queryTrigramFts(ctx, trigramMatch, where, params, fetchLimit).filter((row) => {
      const isLogs = row.kind === "workspace_logs"
      const doc = { title: row.title, author: row.author, body: row.body, isWorkspaceLogs: isLogs }
      if (matchesExclusions(doc, parsed.excludes)) return false
      if (!matchesFallbackLikeGroups(doc, parsed.fallbackLikeGroups)) return false
      const cleanHay = nfkcFold(`${row.title}\n${row.author}\n${isLogs ? stripWorkspaceLogEchoLines(row.body) : row.body}`)
      return parsed.clauses.every((c) => c.branches.some((b) => cleanHay.includes(nfkcFold(b.raw))))
    })
    if (triRows.length > 0) {
      const candidates = sortLexical(triRows.map((r) => ({ ...toCandidate(r, "strict", parsed.clauses.length), matchedByTrigram: true })))
      return { parsed, hits: candidates, tier: "strict", strongSignal: true, ...filters }
    }
  }

  if (parsed.clauses.length === 1 && parsed.clauses[0]!.branches.length === 1) {
    const raw = parsed.clauses[0]!.branches[0]!.raw.trim()
    const chars = [...raw]
    const isShortNonCjk = chars.length > 0 && chars.length < 3 && !chars.some(isCjkChar)
    const isTwoCharCjk = chars.length === 2 && chars.every(isCjkChar)
    if (isShortNonCjk || isTwoCharCjk) {
      const likeHits = runLikeFallback(ctx, [[raw], ...parsed.fallbackLikeGroups], parsed, where, params, fetchLimit)
      if (likeHits.length > 0) {
        return { parsed, hits: likeHits, tier: "like", strongSignal: true, ...filters }
      }
    }
  }

  if (parsed.clauses.length >= 2) {
    const ftsOr = buildTermsFtsMatch(parsed.clauses, "OR")
    let orRows = filterValid(queryTermsFts(ctx, ftsOr, where, params, fetchLimit), parsed, false)
    if (literalBranchTerms.length > 0) {
      const seenIds = new Set(orRows.map((r) => r.id))
      const extraOr = filterValid(queryLikeGroups(ctx, [literalBranchTerms], where, params, fetchLimit), parsed, false).filter((r) => !seenIds.has(r.id))
      if (extraOr.length > 0) orRows = [...orRows, ...extraOr]
    }
    if (orRows.length > 0) {
      const docTokens = queryTokensInDocs(
        ctx,
        parsed.clauses,
        orRows.map((row) => row.id),
      )
      const scored = orRows.map((row) => {
        const isLogs = row.kind === "workspace_logs"
        const doc = { title: row.title, author: row.author, body: row.body, isWorkspaceLogs: isLogs }
        const tokSet = docTokens.get(row.id)!
        const matchedIdx: number[] = []
        for (let ci = 0; ci < parsed.clauses.length; ci++) {
          if (clauseMatchesDoc(doc, parsed.clauses[ci]!, tokSet)) matchedIdx.push(ci)
        }
        return { row, doc, tokSet, matchedIdx }
      })

      const quorum = Math.max(2, Math.ceil(parsed.clauses.length * 0.5))
      const tier2 = scored.filter((item) => item.matchedIdx.length >= quorum)
      if (tier2.length > 0) {
        const candidates = sortLexical(tier2.map((item) => toCandidate(item.row, "partial", item.matchedIdx.length)))
        const topMatched = candidates[0]!.matchedClauses
        const strongSignal = topMatched >= 3 && topMatched / parsed.clauses.length >= 0.7
        return { parsed, hits: candidates, tier: "partial", strongSignal, docTokens, ...filters }
      }

      const totals = getTotals()
      const tier3 = scored.filter((item) => {
        if (!item.matchedIdx.length) return false
        return item.matchedIdx.some((ci) => {
          const clause = parsed.clauses[ci]!
          return clause.branches.some((branch, bi) => {
            if (isGenericBranch(branch)) return false
            if (!branchMatchesDoc(item.doc, branch, item.tokSet)) return false
            return !isHighDfBranch(getBranchDf(ci, bi), item.row.data_source_id, totals)
          })
        })
      })
      if (tier3.length > 0) {
        const candidates = sortLexical(tier3.map((item) => toCandidate(item.row, "relaxed", item.matchedIdx.length)))
        return { parsed, hits: candidates, tier: "relaxed", strongSignal: false, docTokens, ...filters }
      }
    }
  }

  if (parsed.clauses.length >= 2 && parsed.clauses.every((c) => c.branches.length === 1)) {
    const rawTerms = parsed.clauses.map((c) => c.branches[0]!.raw.trim()).filter(Boolean)
    if (rawTerms.length === parsed.clauses.length && rawTerms.some((t) => [...t].length < 3 && ![...t].some(isCjkChar))) {
      const likeHits = runLikeFallback(ctx, [...rawTerms.map((t) => [t]), ...parsed.fallbackLikeGroups], parsed, where, params, fetchLimit)
      if (likeHits.length > 0) {
        return { parsed, hits: likeHits, tier: "like", strongSignal: true, ...filters }
      }
    }
  }

  return { parsed, hits: [], tier: "none", strongSignal: false, ...filters }
}

export function hasReadyChunksInScope(
  ctx: Ctx,
  dataSourceIds: string[],
  modelKey: string,
  filters: { author?: string; since?: string; until?: string },
): boolean {
  if (!dataSourceIds.length) return false
  const { where, params } = buildMetadataSql(dataSourceIds, filters)
  return !!ctx.db.get(
    `SELECT 1
     FROM data_source_documents d
     CROSS JOIN data_source_chunks c ON c.doc_rowid = d.id
     WHERE ${where} AND d.chunks_dirty = 0 AND c.embedding_model = ? AND c.embedding IS NOT NULL
     LIMIT 1`,
    ...params,
    modelKey,
  )
}

export type SemanticHit = {
  docRowid: number
  dataSourceId: string
  dataSourceName: string
  docId: string
  title: string
  author: string
  ts: string
  integrity: Integrity
  body: string
  isWorkspaceLogs: boolean
  isScheduled: boolean
  cosine: number
  winningChunk: { charStart: number; charEnd: number; lineStart: number; lineEnd: number }
}

export type SemanticScanResult = {
  hits: SemanticHit[]
  evaluatedDocRowids: Set<number>
  scanCapped: boolean
  dimensionMismatch: boolean
}

type CursorRow = {
  doc_rowid: number
  data_source_id: string
  ts: string
  char_start: number
  char_end: number
  line_start: number
  line_end: number
  embedding: Buffer
}

export function semanticKWayScan(
  ctx: Ctx,
  dataSourceIds: string[],
  modelKey: string,
  queryVec: Float32Array,
  filters: { author?: string; since?: string; until?: string },
  parsed: ParsedQuery,
): SemanticScanResult {
  if (!dataSourceIds.length) {
    return { hits: [], evaluatedDocRowids: new Set(), scanCapped: false, dimensionMismatch: false }
  }

  const singleFilterParts = ["d.data_source_id = ?", "d.chunks_dirty = 0", "c.embedding_model = ?", "c.embedding IS NOT NULL"]
  const extraParams: string[] = []
  if (filters.author) {
    singleFilterParts.push("nfkc_fold(d.author) = nfkc_fold(?)")
    extraParams.push(filters.author)
  }
  if (filters.since || filters.until) {
    singleFilterParts.push("d.ts > ''")
    if (filters.since) {
      singleFilterParts.push("d.ts >= ?")
      extraParams.push(filters.since)
    }
    if (filters.until) {
      singleFilterParts.push("d.ts <= ?")
      extraParams.push(filters.until)
    }
  }

  const sql = `SELECT d.id AS doc_rowid, d.data_source_id, d.ts, c.char_start, c.char_end, c.line_start, c.line_end, c.embedding
               FROM data_source_documents d
               CROSS JOIN data_source_chunks c ON c.doc_rowid = d.id
               WHERE ${singleFilterParts.join(" AND ")}
               ORDER BY d.ts DESC, d.id DESC`
  type Stream = { iter: IterableIterator<CursorRow>; head: CursorRow | null }
  const streams: Stream[] = []

  const expectedByteLen = queryVec.byteLength
  const bestByDoc = new Map<number, { cosine: number; chunk: { charStart: number; charEnd: number; lineStart: number; lineEnd: number } }>()
  const evaluatedDocRowids = new Set<number>()
  const mismatchedDocRowids = new Set<number>()
  let scanned = 0
  let scanCapped = false
  let dimensionMismatch = false
  let lastDocRowid: number | null = null

  const compareHead = (a: CursorRow, b: CursorRow) => {
    if (a.ts !== b.ts) return a.ts > b.ts ? 1 : -1
    return a.doc_rowid - b.doc_rowid
  }

  try {
    for (const dsId of dataSourceIds) {
      const iter = ctx.db.raw.prepare(sql).iterate(dsId, modelKey, ...extraParams) as IterableIterator<CursorRow>
      const first = iter.next()
      if (!first.done) streams.push({ iter, head: first.value })
    }
    while (streams.length > 0) {
      let bestIdx = 0
      for (let i = 1; i < streams.length; i++) {
        if (compareHead(streams[i]!.head!, streams[bestIdx]!.head!) > 0) bestIdx = i
      }
      const chosen = streams[bestIdx]!
      const row = chosen.head!

      if (scanned >= SEMANTIC_SCAN_CAP) {
        scanCapped = true
        if (lastDocRowid !== null && row.doc_rowid === lastDocRowid) {
          evaluatedDocRowids.delete(lastDocRowid)
        }
        break
      }

      scanned++
      lastDocRowid = row.doc_rowid
      if (row.embedding.byteLength !== expectedByteLen) {
        dimensionMismatch = true
        mismatchedDocRowids.add(row.doc_rowid)
      } else {
        evaluatedDocRowids.add(row.doc_rowid)
        const cos = dotCosine(queryVec, blobToVector(row.embedding))
        const prev = bestByDoc.get(row.doc_rowid)
        if (!prev || cos > prev.cosine) {
          bestByDoc.set(row.doc_rowid, {
            cosine: cos,
            chunk: { charStart: row.char_start, charEnd: row.char_end, lineStart: row.line_start, lineEnd: row.line_end },
          })
        }
      }

      const next = chosen.iter.next()
      if (next.done) streams.splice(bestIdx, 1)
      else chosen.head = next.value
    }
  } finally {
    for (const s of streams) s.iter.return?.()
  }

  for (const docRowid of mismatchedDocRowids) evaluatedDocRowids.delete(docRowid)

  if (!bestByDoc.size) {
    return { hits: [], evaluatedDocRowids, scanCapped, dimensionMismatch }
  }

  const { minCosine, relativeDrop } = effectiveSemanticCutoffs(ctx.config.data_source_search.embedding)
  const aboveFloor = [...bestByDoc.entries()].filter(([, v]) => v.cosine >= minCosine).sort((a, b) => b[1].cosine - a[1].cosine)
  if (!aboveFloor.length) {
    return { hits: [], evaluatedDocRowids, scanCapped, dimensionMismatch }
  }

  const loadRows = (ids: number[]) =>
    new Map(
      ctx.db
        .all<RawDocRow>(
          `SELECT d.id, d.data_source_id, s.name AS data_source_name, s.kind, d.doc_id, d.title, d.author, d.ts, d.integrity, d.body,
                  CASE WHEN s.kind = 'workspace_logs' AND json_extract(d.metadata, '$.scheduled') = 1 THEN 1 ELSE 0 END AS scheduled
           FROM data_source_documents d
           JOIN data_sources s ON s.id = d.data_source_id
           WHERE d.id IN (${ids.map(() => "?").join(", ")})`,
          ...ids,
        )
        .map((r) => [r.id, r]),
    )

  const hits: SemanticHit[] = []
  let cutoff = minCosine
  let hasTop = false

  if (parsed.excludes.length === 0) {
    cutoff = Math.max(minCosine, aboveFloor[0]![1].cosine - relativeDrop)
    const qualifying = aboveFloor.filter(([, v]) => v.cosine >= cutoff).slice(0, 200)
    const byId = loadRows(qualifying.map(([id]) => id))
    for (const [docRowid, info] of qualifying) {
      const row = byId.get(docRowid)
      if (!row) continue
      const isWorkspaceLogs = row.kind === "workspace_logs"
      hits.push({
        docRowid,
        dataSourceId: row.data_source_id,
        dataSourceName: row.data_source_name,
        docId: row.doc_id,
        title: row.title,
        author: row.author,
        ts: row.ts,
        integrity: row.integrity,
        body: row.body,
        isWorkspaceLogs,
        isScheduled: isWorkspaceLogs && row.scheduled === 1,
        cosine: info.cosine,
        winningChunk: info.chunk,
      })
    }
  } else {
    for (let offset = 0; offset < aboveFloor.length && hits.length < 200; offset += 64) {
      const slice = aboveFloor.slice(offset, offset + 64)
      if (hasTop && slice[0]![1].cosine < cutoff) break
      const byId = loadRows(slice.map(([id]) => id))
      for (const [docRowid, info] of slice) {
        if (hasTop && info.cosine < cutoff) break
        const row = byId.get(docRowid)
        if (!row) continue
        const isWorkspaceLogs = row.kind === "workspace_logs"
        if (matchesExclusions({ title: row.title, author: row.author, body: row.body, isWorkspaceLogs }, parsed.excludes)) continue
        if (!hasTop) {
          hasTop = true
          cutoff = Math.max(minCosine, info.cosine - relativeDrop)
        }
        hits.push({
          docRowid,
          dataSourceId: row.data_source_id,
          dataSourceName: row.data_source_name,
          docId: row.doc_id,
          title: row.title,
          author: row.author,
          ts: row.ts,
          integrity: row.integrity,
          body: row.body,
          isWorkspaceLogs,
          isScheduled: isWorkspaceLogs && row.scheduled === 1,
          cosine: info.cosine,
          winningChunk: info.chunk,
        })
        if (hits.length >= 200) break
      }
    }
  }
  return { hits, evaluatedDocRowids, scanCapped, dimensionMismatch }
}

export function fuseAndFormatHits(
  ctx: Ctx,
  lexical: LexicalSearchResult,
  semantic: SemanticScanResult | null,
  modelKey: string | null,
  allowedDataSourceIds: Set<string>,
  opts: { scrub?: (text: string) => string } = {},
): { hits: SearchHit[]; matchMode: SearchMatchMode; scanCapped: boolean } {
  const lexFiltered = lexical.hits.filter((h) => allowedDataSourceIds.has(h.dataSourceId))
  const semFiltered = (semantic?.hits ?? []).filter((h) => allowedDataSourceIds.has(h.dataSourceId))
  const semRanWithHits = semFiltered.length > 0

  type Fused = {
    docRowid: number
    dataSourceId: string
    dataSourceName: string
    docId: string
    title: string
    author: string
    ts: string
    integrity: Integrity
    body: string
    isWorkspaceLogs: boolean
    isScheduled: boolean
    score: number
    fromLexical: boolean
    fromSemantic: boolean
    lexicalTier?: "strict" | "partial" | "relaxed" | "like"
    matchedByTrigram?: boolean
    winningChunk?: { charStart: number; charEnd: number; lineStart: number; lineEnd: number }
  }

  const map = new Map<number, Fused>()

  if (semRanWithHits) {
    const semIds = new Set(semFiltered.map((h) => h.docRowid))
    const hasUnembedded = (docRowid: number) =>
      !!ctx.db.get("SELECT 1 FROM data_source_chunks WHERE doc_rowid = ? AND (embedding IS NULL OR embedding_model != ?) LIMIT 1", docRowid, modelKey ?? "")

    for (let i = 0; i < lexFiltered.length; i++) {
      const h = lexFiltered[i]!
      if (h.tier === "relaxed" && !semIds.has(h.docRowid)) {
        const evaluated = semantic!.evaluatedDocRowids.has(h.docRowid)
        if (evaluated && !hasUnembedded(h.docRowid)) continue
      }
      const weight = h.tier === "relaxed" ? 0.05 : 1.0
      map.set(h.docRowid, {
        docRowid: h.docRowid,
        dataSourceId: h.dataSourceId,
        dataSourceName: h.dataSourceName,
        docId: h.docId,
        title: h.title,
        author: h.author,
        ts: h.ts,
        integrity: h.integrity,
        body: h.body,
        isWorkspaceLogs: h.isWorkspaceLogs,
        isScheduled: h.isScheduled,
        score: weight / (RRF_K + i + 1),
        fromLexical: true,
        fromSemantic: false,
        lexicalTier: h.tier,
        matchedByTrigram: h.matchedByTrigram,
      })
    }

    for (let i = 0; i < semFiltered.length; i++) {
      const h = semFiltered[i]!
      const semContrib = 1.0 / (RRF_K + i + 1)
      const prev = map.get(h.docRowid)
      if (prev) {
        prev.score += semContrib
        prev.fromSemantic = true
        prev.winningChunk = h.winningChunk
      } else {
        map.set(h.docRowid, {
          docRowid: h.docRowid,
          dataSourceId: h.dataSourceId,
          dataSourceName: h.dataSourceName,
          docId: h.docId,
          title: h.title,
          author: h.author,
          ts: h.ts,
          integrity: h.integrity,
          body: h.body,
          isWorkspaceLogs: h.isWorkspaceLogs,
          isScheduled: h.isScheduled,
          score: semContrib,
          fromLexical: false,
          fromSemantic: true,
          winningChunk: h.winningChunk,
        })
      }
    }

    for (const entry of map.values()) {
      if (entry.isScheduled) entry.score *= 0.75
    }
  } else {
    for (let i = 0; i < lexFiltered.length; i++) {
      const h = lexFiltered[i]!
      map.set(h.docRowid, {
        docRowid: h.docRowid,
        dataSourceId: h.dataSourceId,
        dataSourceName: h.dataSourceName,
        docId: h.docId,
        title: h.title,
        author: h.author,
        ts: h.ts,
        integrity: h.integrity,
        body: h.body,
        isWorkspaceLogs: h.isWorkspaceLogs,
        isScheduled: h.isScheduled,
        score: 1.0 / (RRF_K + i + 1),
        fromLexical: true,
        fromSemantic: false,
        lexicalTier: h.tier,
        matchedByTrigram: h.matchedByTrigram,
      })
    }
  }

  const ordered = [...map.values()].sort((a, b) => b.score - a.score || compareTsDesc(a.ts, b.ts) || b.docRowid - a.docRowid).slice(0, lexical.limit)

  const hits: SearchHit[] = ordered.map((item) => {
    const title = opts.scrub ? opts.scrub(item.title) : item.title
    const author = opts.scrub ? opts.scrub(item.author) : item.author
    const body = opts.scrub ? opts.scrub(item.body) : item.body
    const bodyScrubbed = title !== item.title || author !== item.author || body !== item.body
    let winningChunk = item.winningChunk
    if (winningChunk && body !== item.body) {
      const starts = buildLineStarts(body)
      const charStart = starts[Math.min(Math.max(0, winningChunk.lineStart - 1), starts.length - 1)] ?? 0
      const charEnd = winningChunk.lineEnd < starts.length ? starts[winningChunk.lineEnd]! : body.length
      winningChunk = { ...winningChunk, charStart, charEnd }
    }
    const snip = extractLineNumberedSnippets(body, lexical.parsed.rawHighlights, {
      title,
      isWorkspaceLogs: item.isWorkspaceLogs,
      winningChunk,
    })
    return {
      docRowid: item.docRowid,
      dataSourceId: item.dataSourceId,
      dataSourceName: item.dataSourceName,
      docId: item.docId,
      title,
      author,
      ts: item.ts,
      integrity: item.integrity,
      ...(snip.lines ? { lines: snip.lines } : {}),
      snippet: snip.snippet,
      isWorkspaceLogs: item.isWorkspaceLogs,
      body,
      fromLexical: item.fromLexical,
      fromSemantic: item.fromSemantic,
      lexicalTier: item.lexicalTier,
      matchedByTrigram: item.matchedByTrigram,
      ...(bodyScrubbed ? { bodyScrubbed: true } : {}),
    }
  })

  return {
    hits,
    matchMode: computeMatchMode(hits),
    scanCapped: !!semantic?.scanCapped && hits.length > 0,
  }
}

export function computeMatchMode(hits: Pick<SearchHit, "fromLexical" | "fromSemantic" | "lexicalTier">[]): SearchMatchMode {
  if (!hits.length) return "none"
  const hasLex = hits.some((h) => h.fromLexical)
  const hasSem = hits.some((h) => h.fromSemantic)
  if (hasLex && hasSem) return "hybrid"
  if (hasSem) return "semantic"
  const tiers = new Set(hits.map((h) => h.lexicalTier).filter(Boolean))
  if (tiers.has("strict")) return "strict"
  if (tiers.has("partial")) return "partial"
  if (tiers.has("like")) return "like"
  return "relaxed"
}

export function computeBlpSafeTerms(
  parsed: ParsedQuery,
  hits: Pick<SearchHit, "docRowid" | "title" | "author" | "body" | "isWorkspaceLogs" | "lexicalTier" | "matchedByTrigram" | "bodyScrubbed">[],
  cachedTokens?: Map<number, Set<string>>,
): { matchedTerms: string[]; unmatchedTerms: string[] } {
  const groupDisplays = parsed.fallbackLikeGroups.map((g) => (g.length === 1 ? g[0]! : g.join(" OR ")))
  if (!parsed.clauses.length && !parsed.fallbackLikeGroups.length) {
    return { matchedTerms: [], unmatchedTerms: [] }
  }
  if (!hits.length) {
    return { matchedTerms: [], unmatchedTerms: [...parsed.clauses.map((c) => c.display), ...groupDisplays] }
  }

  const tokenSets = parsed.clauses.length
    ? hits.map((h) => {
        if (h.lexicalTier === "like" || h.matchedByTrigram) return undefined
        if (!h.bodyScrubbed) {
          const cached = cachedTokens?.get(h.docRowid)
          if (cached) return cached
        }
        return buildIndexedTokenSet(h)
      })
    : []

  const matched: string[] = []
  const unmatched: string[] = []
  for (const clause of parsed.clauses) {
    const anyHit = hits.some((h, idx) => clauseMatchesDoc(h, clause, tokenSets[idx]))
    if (anyHit) matched.push(clause.display)
    else unmatched.push(clause.display)
  }
  for (let gi = 0; gi < parsed.fallbackLikeGroups.length; gi++) {
    const group = parsed.fallbackLikeGroups[gi]!
    const display = groupDisplays[gi]!
    const anyHit = hits.some((h) => {
      const body = h.isWorkspaceLogs ? stripWorkspaceLogEchoLines(h.body) : h.body
      const hay = nfkcFold(`${h.title}\n${h.author}\n${body}`)
      return group.some((t) => hay.includes(nfkcFold(t)))
    })
    if (anyHit) matched.push(display)
    else unmatched.push(display)
  }
  return { matchedTerms: matched, unmatchedTerms: unmatched }
}

export function buildSearchNote(
  ctx: Ctx,
  opts: { hitCount: number; scanCapped: boolean; queryEmbedSkippedReason?: "lexical_only" | "backfilling" | "degraded" | null },
): string | undefined {
  const notes: string[] = []
  const state = ctx.embeddings.runtimeState()
  const runtimeState = opts.queryEmbedSkippedReason ?? (state === "lexical_only" || state === "backfilling" || state === "degraded" ? state : null)

  if (opts.hitCount === 0) {
    notes.push("No documents matched. Try 2-4 core nouns, use OR for synonyms, or remove date/author filters.")
    if (runtimeState === "backfilling") notes.push("Search index is still backfilling; try again shortly.")
    else if (runtimeState === "degraded") notes.push("Semantic search is temporarily unavailable; searched by keywords only.")
    else if (runtimeState === "lexical_only") notes.push("Keyword search mode is active.")
    return notes.join(" ")
  }

  if (opts.scanCapped) {
    notes.push("Semantic scan was capped at the newest 50,000 chunks; narrow with data_source_id, since, until, or author if looking for older documents.")
  }
  if (runtimeState === "backfilling") notes.push("Search index is still backfilling; some newer documents may only match by keywords.")
  else if (runtimeState === "degraded") notes.push("Semantic search is temporarily unavailable; results came from keyword search only.")
  return notes.length ? notes.join(" ") : undefined
}

export function activeModelKey(ctx: Ctx): string | null {
  return canonicalEmbeddingModelKey(ctx.config.data_source_search.embedding)
}
