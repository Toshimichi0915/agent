import { createRequire } from "node:module"

import { prettyJson } from "../../shared/exec.ts"
import { sha256hex } from "../crypto.ts"
import { fold, nfkcFold } from "../db/index.ts"
import { invalid } from "../errors.ts"

export const SEARCH_HASH_PREFIX = "v1:"
export const MAX_QUERY_BYTES = 1024
export const MAX_POSITIVE_CLAUSES = 16
export const MAX_EXCLUSIONS = 8
export const MAX_CHUNKS_PER_DOC = 256
const HEAD_CHUNKS_CAP = 192
const TAIL_CHUNKS_CAP = 64
const CHUNK_TARGET_CHARS = 1000
const CHUNK_OVERLAP_CHARS = 150
const CJK_SLICE_CHARS = 1500
const ASYNC_YIELD_THRESHOLD = 64 * 1024

const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/
const cjkRunRe = () => /([\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaffー]+)|([^\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaffー]+)/g
const nonCjkTokenRe = () => /[\p{L}\p{N}][\p{L}\p{N}_.%-]*[\p{L}\p{N}%]|[\p{L}\p{N}]/gu
const KATAKANA_ONLY_RE = /^[\u30a0-\u30ffー]+$/
const ECHO_LINE_RE = /^\s*Action:\s*(?:Searched|Tried to search)\s+(?:data\s+sources|dofs?)\b/i

const EN_STOPWORDS = new Set([
  "a",
  "an",
  "the",
  "in",
  "on",
  "of",
  "to",
  "for",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "being",
  "and",
  "or",
  "but",
  "with",
  "by",
  "from",
  "at",
  "as",
  "it",
  "its",
  "this",
  "that",
  "these",
  "those",
  "we",
  "our",
  "you",
  "your",
  "they",
  "their",
  "do",
  "does",
  "did",
  "have",
  "has",
  "had",
  "can",
  "could",
  "should",
  "would",
  "will",
  "about",
  "into",
  "after",
  "before",
  "when",
  "where",
  "what",
  "which",
  "who",
  "how",
  "why",
  "any",
  "all",
])

const JA_STOPWORDS = new Set([
  "の",
  "に",
  "は",
  "を",
  "が",
  "て",
  "た",
  "し",
  "す",
  "る",
  "い",
  "う",
  "な",
  "れ",
  "さ",
  "だ",
  "で",
  "と",
  "も",
  "や",
  "か",
  "ね",
  "よ",
  "ん",
  "こと",
  "もの",
  "ため",
  "よう",
  "それ",
  "これ",
  "あれ",
  "いる",
  "ある",
  "する",
  "なる",
  "できる",
  "れる",
  "られる",
  "ない",
  "せる",
  "させる",
])

export const GENERIC_BOILERPLATE_TERMS = new Set([
  "mode",
  "status",
  "done",
  "waiting",
  "execution",
  "plan",
  "user",
  "agent",
  "action",
  "review",
  "notes",
  "note",
  "check",
  "update",
  "fix",
  "error",
  "issue",
  "system",
  "データ",
  "モード",
  "検索",
  "確認",
  "設定",
  "対応",
  "修正",
  "問題",
  "エラ",
  "エラー",
  "テスト",
  "処理",
  "記録",
  "手順",
  "変更",
])

type LinderaToken = { surface: string; details?: string[]; free(): void }
type LinderaTokenizer = { tokenize(text: string): LinderaToken[] }

let cachedLindera: LinderaTokenizer | null = null

export function isLinderaLoaded(): boolean {
  return cachedLindera !== null
}

function getLindera(): LinderaTokenizer {
  if (cachedLindera) return cachedLindera
  const require = createRequire(import.meta.url)
  const mod = require("lindera-wasm-ipadic-nodejs") as {
    TokenizerBuilder: new () => { setDictionary(uri: string): void; setMode(mode: string): void; build(): LinderaTokenizer }
  }
  const builder = new mod.TokenizerBuilder()
  builder.setDictionary("embedded://ipadic")
  builder.setMode("normal")
  cachedLindera = builder.build()
  return cachedLindera
}

export function computeSearchHash(title: string, author: string, body: string): string {
  return `${SEARCH_HASH_PREFIX}${sha256hex(`${title}\0${author}\0${body}`)}`
}

export function stripWorkspaceLogEchoLines(body: string): string {
  if (!body) return body
  return body
    .split("\n")
    .filter((line) => !ECHO_LINE_RE.test(line))
    .join("\n")
}

export function normalizeKatakana(token: string): string {
  if (token.length >= 3 && token.endsWith("ー") && KATAKANA_ONLY_RE.test(token)) return token.slice(0, -1)
  return token
}

function splitCamelCase(ident: string): string[] {
  return ident
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/\s+/)
    .filter(Boolean)
}

function expandNonCjkForIndex(raw: string): string[] {
  const folded = fold(raw)
  if (!folded) return []
  const out = new Set<string>([folded])
  if (folded.endsWith("%") && folded.length > 1) out.add(folded.slice(0, -1))
  const sepParts = raw.split(/[_\-.]+/).filter(Boolean)
  if (sepParts.length > 1) {
    for (const part of sepParts) {
      const pf = fold(part)
      if (pf) out.add(pf)
      if (pf.endsWith("%") && pf.length > 1) out.add(pf.slice(0, -1))
      const camel = splitCamelCase(part)
      if (camel.length > 1) {
        for (const c of camel) out.add(fold(c))
      }
      const numUnit = /^(\d+)([a-z%]+)$/i.exec(pf)
      if (numUnit) {
        out.add(numUnit[1]!)
        out.add(numUnit[2]!)
      }
    }
  }
  const camel = splitCamelCase(raw)
  if (camel.length > 1) {
    for (let i = 0; i < camel.length; i++) {
      out.add(fold(camel[i]!))
      if (i > 0) out.add(fold(camel.slice(i).join("")))
      if (i + 1 < camel.length) out.add(fold(camel[i]! + camel[i + 1]!))
    }
  }
  const numUnit = /^(\d+)([a-z%]+)$/i.exec(folded)
  if (numUnit) {
    out.add(numUnit[1]!)
    out.add(numUnit[2]!)
  }
  return [...out]
}

function querySubparts(raw: string): string[] {
  const folded = fold(raw)
  const parts: string[] = []
  const sepParts = raw.split(/[_\-.]+/).filter(Boolean)
  if (sepParts.length > 1) {
    for (const p of sepParts) {
      const camel = splitCamelCase(p)
      if (camel.length > 1) parts.push(...camel.map(fold))
      else parts.push(fold(p))
    }
  } else {
    const camel = splitCamelCase(raw)
    if (camel.length > 1) {
      parts.push(...camel.map(fold))
    } else {
      const numUnit = /^(\d+)([a-z%]+)$/i.exec(folded)
      if (numUnit) parts.push(numUnit[1]!, numUnit[2]!)
    }
  }
  const unique = [...new Set(parts.filter(Boolean))]
  return unique.length > 1 ? unique : []
}

export function isCodeLikeToken(raw: string): boolean {
  if (!raw) return false
  if (/[_%./:-]/.test(raw) && /[a-zA-Z0-9]/.test(raw)) return true
  if (/[a-z][A-Z]/.test(raw)) return true
  if (/^[0-9a-f]{7,40}$/i.test(raw) && /[a-f]/i.test(raw) && /\d/.test(raw)) return true
  if (/^[A-Z][A-Z0-9]*_[A-Z0-9_]+$/.test(raw)) return true
  return false
}

function tokenizeCjkSlice(slice: string, forQuery: boolean, keepStopwords: boolean): string[] {
  const tokenizer = getLindera()
  const tokens = tokenizer.tokenize(slice)
  const out: string[] = []
  try {
    for (const tk of tokens) {
      const details = tk.details ?? []
      const pos = details[0] ?? ""
      const basic = details[6] ?? "*"
      const surface = tk.surface.trim()
      if (!surface) continue
      if (pos === "助詞" || pos === "助動詞" || pos === "記号" || pos === "フィラー") continue
      const isInflectable = pos === "動詞" || pos === "形容詞"
      const lemma = isInflectable && basic && basic !== "*" ? basic : surface
      const norm = normalizeKatakana(fold(lemma))
      if (!norm) continue
      if (!keepStopwords && JA_STOPWORDS.has(norm)) continue
      if (forQuery && !keepStopwords && EN_STOPWORDS.has(norm)) continue
      out.push(norm)
      if (!forQuery) {
        const surfNorm = normalizeKatakana(fold(surface))
        if (surfNorm && surfNorm !== norm && !JA_STOPWORDS.has(surfNorm)) out.push(surfNorm)
      }
    }
  } finally {
    for (const tk of tokens) tk.free()
  }
  return out
}

export function tokenizeForIndex(rawText: string): string {
  if (!rawText) return ""
  const text = rawText.normalize("NFKC")
  const tokens: string[] = []
  for (const m of text.matchAll(cjkRunRe())) {
    if (m[1]) {
      for (let off = 0; off < m[1].length; off += CJK_SLICE_CHARS) {
        tokens.push(...tokenizeCjkSlice(m[1].slice(off, off + CJK_SLICE_CHARS), false, false))
      }
    } else if (m[2]) {
      for (const am of m[2].matchAll(nonCjkTokenRe())) {
        tokens.push(...expandNonCjkForIndex(am[0]))
      }
    }
  }
  return tokens.join(" ")
}

export const containsCjk = (rawText: string): boolean => CJK_CHAR_RE.test(rawText.normalize("NFKC"))

export async function tokenizeForIndexAsync(rawText: string): Promise<string> {
  if (!rawText) return ""
  if (rawText.length <= ASYNC_YIELD_THRESHOLD) return tokenizeForIndex(rawText)
  const text = rawText.normalize("NFKC")
  if (!CJK_CHAR_RE.test(text)) return tokenizeForIndex(text)
  const tokens: string[] = []
  let cjkSinceYield = 0
  for (const m of text.matchAll(cjkRunRe())) {
    if (m[1]) {
      for (let off = 0; off < m[1].length; off += CJK_SLICE_CHARS) {
        const slice = m[1].slice(off, off + CJK_SLICE_CHARS)
        tokens.push(...tokenizeCjkSlice(slice, false, false))
        cjkSinceYield += slice.length
        if (cjkSinceYield >= CJK_SLICE_CHARS) {
          cjkSinceYield = 0
          await new Promise<void>((resolve) => setImmediate(resolve))
        }
      }
    } else if (m[2]) {
      for (const am of m[2].matchAll(nonCjkTokenRe())) {
        tokens.push(...expandNonCjkForIndex(am[0]))
      }
    }
  }
  return tokens.join(" ")
}

export type QueryBranch = {
  tokens: string[]
  raw: string
  isPhrase: boolean
  codeSubparts?: string[]
  literalOnly?: boolean
}

export type QueryClause = {
  branches: QueryBranch[]
  isPhrase: boolean
  rawTerms: string[]
  display: string
  isCodeLike: boolean
}

export type ParsedQuery = {
  raw: string
  positiveQueryText: string
  clauses: QueryClause[]
  excludes: { raw: string; isPhrase: boolean }[]
  rawHighlights: string[]
  fallbackLikeGroups: string[][]
}

type FragmentPiece = { token: string; raw: string; isCjk: boolean }

function tokenizeQueryFragment(raw: string, keepEnStopwords: boolean): { tokens: string[]; rawParts: string[]; pieces: FragmentPiece[] } {
  const text = raw.normalize("NFKC")
  const tokens: string[] = []
  const rawParts: string[] = []
  const pieces: FragmentPiece[] = []
  const seenTokens = new Set<string>()
  for (const m of text.matchAll(cjkRunRe())) {
    if (m[1]) {
      for (let off = 0; off < m[1].length; off += CJK_SLICE_CHARS) {
        const toks = tokenizeCjkSlice(m[1].slice(off, off + CJK_SLICE_CHARS), true, false)
        for (const t of toks) {
          tokens.push(t)
          rawParts.push(t)
          if (!seenTokens.has(t)) {
            seenTokens.add(t)
            pieces.push({ token: t, raw: t, isCjk: true })
          }
        }
      }
    } else if (m[2]) {
      for (const am of m[2].matchAll(nonCjkTokenRe())) {
        const piece = am[0]
        const folded = fold(piece)
        if (!keepEnStopwords && EN_STOPWORDS.has(folded)) continue
        tokens.push(folded)
        rawParts.push(piece)
        if (!seenTokens.has(folded)) {
          seenTokens.add(folded)
          pieces.push({ token: folded, raw: piece, isCjk: false })
        }
      }
    }
  }
  return { tokens: [...new Set(tokens)], rawParts: [...new Set(rawParts)], pieces }
}

function singleBranchFor(raw: string, isPhrase: boolean): QueryBranch | null {
  const { tokens, rawParts } = tokenizeQueryFragment(raw, isPhrase)
  if (!tokens.length) return null
  if (!isPhrase && tokens.length === 1 && rawParts.length === 1 && !CJK_CHAR_RE.test(rawParts[0]!)) {
    const subparts = querySubparts(rawParts[0]!)
    if (subparts.length > 1) return { tokens, raw, isPhrase: false, codeSubparts: subparts }
  }
  return { tokens, raw, isPhrase }
}

export function validateQueryInput(rawQuery: string): string {
  if (rawQuery.includes("\0")) throw invalid("Search queries can't contain NUL characters.")
  if (Buffer.byteLength(rawQuery) > MAX_QUERY_BYTES) throw invalid(`Search queries can be up to ${MAX_QUERY_BYTES} bytes.`)
  return rawQuery.trim()
}

export function parseSearchQuery(rawQuery: string, opts: { rejectEmpty?: boolean } = {}): ParsedQuery {
  const trimmed = validateQueryInput(rawQuery)
  if (!trimmed) {
    if (opts.rejectEmpty) throw invalid("Enter at least one word to search for.")
    return { raw: "", positiveQueryText: "", clauses: [], excludes: [], rawHighlights: [], fallbackLikeGroups: [] }
  }
  const nfkc = trimmed.normalize("NFKC")
  type RawItem = { kind: "term" | "phrase" | "or" | "exclude"; text: string; isPhrase: boolean }
  const items: RawItem[] = []
  const tokenRe = /(-?"[^"]+"|\S+)/g
  let m: RegExpExecArray | null
  while ((m = tokenRe.exec(nfkc)) !== null) {
    const piece = m[1]!
    if (piece === "OR") {
      items.push({ kind: "or", text: "OR", isPhrase: false })
    } else if (piece.startsWith('-"') && piece.endsWith('"') && piece.length > 3) {
      items.push({ kind: "exclude", text: piece.slice(2, -1), isPhrase: true })
    } else if (piece.startsWith('"') && piece.endsWith('"') && piece.length > 2) {
      items.push({ kind: "phrase", text: piece.slice(1, -1), isPhrase: true })
    } else if (piece.startsWith("-") && piece.length > 1 && !piece.startsWith("--") && !/^-\d/.test(piece) && /[\p{L}\p{N}]/u.test(piece.slice(1))) {
      items.push({ kind: "exclude", text: piece.slice(1), isPhrase: false })
    } else {
      items.push({ kind: "term", text: piece, isPhrase: false })
    }
  }

  const positiveRawParts: string[] = []
  const excludes: ParsedQuery["excludes"] = []
  const positiveItems: RawItem[] = []
  for (const item of items) {
    if (item.kind === "exclude") {
      if (excludes.length < MAX_EXCLUSIONS && item.text.trim()) {
        excludes.push({ raw: item.text.trim(), isPhrase: item.isPhrase })
      }
    } else {
      positiveItems.push(item)
      if (item.kind === "phrase") positiveRawParts.push(item.text)
      else if (item.kind === "term") positiveRawParts.push(item.text)
    }
  }

  const hasAnyPositiveToken = positiveItems.some((item) => (item.kind === "term" || item.kind === "phrase") && item.text.trim().length > 0)
  if (!hasAnyPositiveToken) {
    if (excludes.length > 0) throw invalid("Include at least one search word alongside excluded terms.")
    if (opts.rejectEmpty) throw invalid("Enter at least one word to search for.")
    return { raw: trimmed, positiveQueryText: "", clauses: [], excludes: [], rawHighlights: [], fallbackLikeGroups: [] }
  }

  const clauses: QueryClause[] = []
  const rawHighlights: string[] = []
  const fallbackLikeGroups: string[][] = []

  let i = 0
  while (i < positiveItems.length) {
    const cur = positiveItems[i]!
    if (cur.kind === "or") {
      i++
      continue
    }
    const group: RawItem[] = [cur]
    while (
      i + 2 < positiveItems.length &&
      positiveItems[i + 1]!.kind === "or" &&
      (positiveItems[i + 2]!.kind === "term" || positiveItems[i + 2]!.kind === "phrase")
    ) {
      group.push(positiveItems[i + 2]!)
      i += 2
    }
    i++

    if (group.length === 1 && group[0]!.kind === "term") {
      const raw = group[0]!.text
      const { tokens, rawParts, pieces } = tokenizeQueryFragment(raw, false)
      if (!tokens.length) continue
      if (CJK_CHAR_RE.test(raw) && (pieces.length > 1 || !pieces[0]!.isCjk)) {
        for (const p of pieces) {
          const subparts = p.isCjk ? [] : querySubparts(p.raw)
          clauses.push({
            branches: [{ tokens: [p.token], raw: p.raw, isPhrase: false, ...(subparts.length > 1 ? { codeSubparts: subparts } : {}) }],
            isPhrase: false,
            rawTerms: [p.raw],
            display: p.raw,
            isCodeLike: isCodeLikeToken(p.raw),
          })
          rawHighlights.push(p.raw, ...subparts)
        }
      } else if (tokens.length === 1 && rawParts.length === 1 && !CJK_CHAR_RE.test(rawParts[0]!)) {
        const subparts = querySubparts(rawParts[0]!)
        clauses.push({
          branches: [{ tokens, raw, isPhrase: false, ...(subparts.length > 1 ? { codeSubparts: subparts } : {}) }],
          isPhrase: false,
          rawTerms: [raw],
          display: raw,
          isCodeLike: isCodeLikeToken(raw),
        })
        rawHighlights.push(raw, ...subparts)
      } else {
        clauses.push({
          branches: [{ tokens, raw, isPhrase: false }],
          isPhrase: false,
          rawTerms: [raw],
          display: raw,
          isCodeLike: isCodeLikeToken(raw),
        })
        rawHighlights.push(raw, ...tokens)
      }
    } else {
      const branches: QueryBranch[] = []
      const raws: string[] = []
      const literalBranches: { raw: string; isPhrase: boolean }[] = []
      let anyCode = false
      for (const g of group) {
        if (isCodeLikeToken(g.text)) anyCode = true
        const branch = singleBranchFor(g.text, g.kind === "phrase")
        if (branch) {
          branches.push(branch)
          raws.push(g.text)
          rawHighlights.push(g.text, ...(branch.codeSubparts ?? []))
        } else if (g.text.trim() && (g.kind === "phrase" || !/[\p{L}\p{N}]/u.test(g.text))) {
          const trimmedItem = g.text.trim()
          literalBranches.push({ raw: trimmedItem, isPhrase: g.kind === "phrase" })
          rawHighlights.push(trimmedItem)
        }
      }
      if (branches.length) {
        for (const lit of literalBranches) {
          branches.push({ tokens: [], raw: lit.raw, isPhrase: lit.isPhrase, literalOnly: true })
          raws.push(lit.raw)
        }
        const isPhrase = branches.every((b) => b.isPhrase)
        const display =
          branches.length === 1 ? (isPhrase ? `"${raws[0]!}"` : raws[0]!) : branches.map((b, idx) => (b.isPhrase ? `"${raws[idx]!}"` : raws[idx]!)).join(" OR ")
        clauses.push({
          branches,
          isPhrase,
          rawTerms: raws,
          display,
          isCodeLike: anyCode,
        })
      } else if (literalBranches.length) {
        fallbackLikeGroups.push([...new Set(literalBranches.map((l) => l.raw))])
      }
    }
  }

  if (!clauses.length && !fallbackLikeGroups.length) {
    let idx = 0
    while (idx < positiveItems.length) {
      const cur = positiveItems[idx]!
      if (cur.kind === "or") {
        idx++
        continue
      }
      const grp = [cur]
      while (
        idx + 2 < positiveItems.length &&
        positiveItems[idx + 1]!.kind === "or" &&
        (positiveItems[idx + 2]!.kind === "term" || positiveItems[idx + 2]!.kind === "phrase")
      ) {
        grp.push(positiveItems[idx + 2]!)
        idx += 2
      }
      idx++
      const branches: QueryBranch[] = []
      const raws: string[] = []
      for (const item of grp) {
        const { tokens } = tokenizeQueryFragment(item.text, true)
        if (tokens.length) {
          branches.push({ tokens, raw: item.text, isPhrase: item.kind === "phrase" })
          raws.push(item.text)
          rawHighlights.push(...tokens)
        }
      }
      if (branches.length) {
        const isPhrase = branches.every((b) => b.isPhrase)
        const display =
          branches.length === 1 ? (isPhrase ? `"${raws[0]!}"` : raws[0]!) : branches.map((b, bi) => (b.isPhrase ? `"${raws[bi]!}"` : raws[bi]!)).join(" OR ")
        clauses.push({
          branches,
          isPhrase,
          rawTerms: raws,
          display,
          isCodeLike: raws.some(isCodeLikeToken),
        })
      }
    }
    if (!clauses.length) {
      let fi = 0
      while (fi < positiveItems.length) {
        const cur = positiveItems[fi]!
        if (cur.kind === "or") {
          fi++
          continue
        }
        const grp = [cur.text.trim()]
        while (
          fi + 2 < positiveItems.length &&
          positiveItems[fi + 1]!.kind === "or" &&
          (positiveItems[fi + 2]!.kind === "term" || positiveItems[fi + 2]!.kind === "phrase")
        ) {
          grp.push(positiveItems[fi + 2]!.text.trim())
          fi += 2
        }
        fi++
        const clean = [...new Set(grp.filter(Boolean))]
        if (clean.length) {
          fallbackLikeGroups.push(clean)
          rawHighlights.push(...clean)
        }
      }
    }
  }

  const seen = new Set<string>()
  const deduped: QueryClause[] = []
  for (const c of clauses) {
    const key = JSON.stringify(c.branches.map((b) => [b.isPhrase, !!b.literalOnly, b.tokens, b.raw.toLowerCase()]))
    if (seen.has(key)) continue
    seen.add(key)
    deduped.push(c)
    if (deduped.length >= MAX_POSITIVE_CLAUSES) break
  }

  const seenGroups = new Set<string>()
  const dedupedGroups: string[][] = []
  for (const g of fallbackLikeGroups) {
    const key = JSON.stringify(g)
    if (seenGroups.has(key)) continue
    seenGroups.add(key)
    dedupedGroups.push(g)
    if (dedupedGroups.length >= MAX_POSITIVE_CLAUSES) break
  }

  return {
    raw: trimmed,
    positiveQueryText: positiveRawParts.join(" ").trim(),
    clauses: deduped,
    excludes,
    rawHighlights: [...new Set(rawHighlights.filter(Boolean))],
    fallbackLikeGroups: dedupedGroups,
  }
}

export const ftsQuote = (token: string) => `"${token.replaceAll('"', '""')}"`

export function foldLatinDiacritics(token: string): string {
  return token
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .normalize("NFC")
}

export function buildIndexedTokenSet(doc: { title: string; author: string; body: string; isWorkspaceLogs: boolean }): Set<string> {
  const body = doc.isWorkspaceLogs ? stripWorkspaceLogEchoLines(doc.body) : doc.body
  const set = new Set<string>()
  for (const tok of tokenizeForIndex(`${doc.title}\n${doc.author}\n${body}`).split(" ")) {
    if (!tok) continue
    set.add(tok)
    const ascii = foldLatinDiacritics(tok)
    if (ascii !== tok) set.add(ascii)
  }
  return set
}

export function branchToFts(branch: QueryBranch): string {
  if (branch.codeSubparts && branch.codeSubparts.length > 1) {
    return `(${ftsQuote(branch.tokens[0]!)} OR (${branch.codeSubparts.map(ftsQuote).join(" AND ")}))`
  }
  if (branch.tokens.length === 1) return ftsQuote(branch.tokens[0]!)
  return `(${branch.tokens.map(ftsQuote).join(" AND ")})`
}

export function clauseToFts(clause: QueryClause): string {
  const parts = clause.branches.filter((b) => !b.literalOnly).map(branchToFts)
  if (!parts.length) return ""
  return parts.length === 1 ? parts[0]! : `(${parts.join(" OR ")})`
}

export function buildTermsFtsMatch(clauses: QueryClause[], op: "AND" | "OR"): string {
  const parts = clauses.map(clauseToFts).filter(Boolean)
  if (!parts.length) return ""
  return parts.join(` ${op} `)
}

export function matchesFallbackLikeGroups(doc: { title: string; author: string; body: string; isWorkspaceLogs: boolean }, groups: string[][]): boolean {
  if (!groups.length) return true
  const body = doc.isWorkspaceLogs ? stripWorkspaceLogEchoLines(doc.body) : doc.body
  const haystack = nfkcFold(`${doc.title}\n${doc.author}\n${body}`)
  return groups.every((group) =>
    group.some((t) => {
      const needle = nfkcFold(t)
      return !needle || haystack.includes(needle)
    }),
  )
}

export function matchesExclusions(doc: { title: string; author: string; body: string; isWorkspaceLogs: boolean }, excludes: ParsedQuery["excludes"]): boolean {
  if (!excludes.length) return false
  const body = doc.isWorkspaceLogs ? stripWorkspaceLogEchoLines(doc.body) : doc.body
  const haystack = nfkcFold(`${doc.title}\n${doc.author}\n${body}`)
  return excludes.some((ex) => {
    const needle = nfkcFold(ex.raw)
    return needle.length > 0 && haystack.includes(needle)
  })
}

export function matchesRawPhrase(doc: { title: string; author: string; body: string; isWorkspaceLogs: boolean }, phrase: string): boolean {
  const needle = nfkcFold(phrase)
  if (!needle) return true
  const body = doc.isWorkspaceLogs ? stripWorkspaceLogEchoLines(doc.body) : doc.body
  return nfkcFold(`${doc.title}\n${doc.author}\n${body}`).includes(needle)
}

export function matchesAllPhrases(doc: { title: string; author: string; body: string; isWorkspaceLogs: boolean }, clauses: QueryClause[]): boolean {
  let tokSet: Set<string> | undefined
  const getTokSet = () => (tokSet ??= buildIndexedTokenSet(doc))
  for (const clause of clauses) {
    if (!clause.branches.some((b) => b.isPhrase)) continue
    if (clause.branches.some((b) => (b.isPhrase || b.literalOnly) && matchesRawPhrase(doc, b.raw))) continue
    const nonPhraseMatched = clause.branches.some((b) => !b.isPhrase && !b.literalOnly && clauseMatchesDoc(doc, { ...clause, branches: [b] }, getTokSet()))
    if (!nonPhraseMatched) return false
  }
  return true
}

export function branchMatchesDoc(
  doc: { title: string; author: string; body: string; isWorkspaceLogs: boolean },
  branch: QueryBranch,
  indexedTokenSet?: Set<string>,
  preFolded?: string,
): boolean {
  const rawFolded = preFolded ?? nfkcFold(`${doc.title}\n${doc.author}\n${doc.isWorkspaceLogs ? stripWorkspaceLogEchoLines(doc.body) : doc.body}`)
  if (branch.isPhrase || branch.literalOnly) return rawFolded.includes(nfkcFold(branch.raw))
  if (indexedTokenSet) {
    const hasTok = (t: string) => indexedTokenSet.has(t) || indexedTokenSet.has(foldLatinDiacritics(t))
    if (branch.tokens.every(hasTok)) return true
    if (branch.codeSubparts?.length && branch.codeSubparts.every(hasTok)) return true
    return false
  }
  const rawNeedle = nfkcFold(branch.raw)
  if (rawNeedle && rawFolded.includes(rawNeedle)) return true
  if (branch.tokens.every((t) => rawFolded.includes(t))) return true
  if (branch.codeSubparts?.length && branch.codeSubparts.every((t) => rawFolded.includes(t))) return true
  return false
}

export function clauseMatchesDoc(
  doc: { title: string; author: string; body: string; isWorkspaceLogs: boolean },
  clause: QueryClause,
  indexedTokenSet?: Set<string>,
): boolean {
  const body = doc.isWorkspaceLogs ? stripWorkspaceLogEchoLines(doc.body) : doc.body
  const rawFolded = nfkcFold(`${doc.title}\n${doc.author}\n${body}`)
  return clause.branches.some((branch) => branchMatchesDoc(doc, branch, indexedTokenSet, rawFolded))
}

export type DocChunk = {
  chunkIndex: number
  charStart: number
  charEnd: number
  lineStart: number
  lineEnd: number
  contentSha256: string
  cleanedSlice: string
}

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff

function safeSliceStart(text: string, pos: number): number {
  if (pos > 0 && pos < text.length && isLowSurrogate(text.charCodeAt(pos)) && isHighSurrogate(text.charCodeAt(pos - 1))) return pos + 1
  return pos
}

function safeSliceEnd(text: string, pos: number, minStart: number): number {
  if (pos > minStart && pos < text.length && isHighSurrogate(text.charCodeAt(pos - 1)) && isLowSurrogate(text.charCodeAt(pos))) return pos - 1
  return pos
}

export function buildLineStarts(text: string): number[] {
  const starts = [0]
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1)
  }
  return starts
}

export function offsetToLine(lineStarts: number[], offset: number): number {
  let lo = 0
  let hi = lineStarts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (lineStarts[mid]! <= offset) lo = mid
    else hi = mid - 1
  }
  return lo + 1
}

export function chunkContentHash(title: string, cleanedSlice: string): string {
  const trimmedTitle = title.trim()
  return sha256hex(trimmedTitle ? `${trimmedTitle}\0${cleanedSlice}` : cleanedSlice)
}

export function chunkDocument(title: string, rawBody: string, opts: { isWorkspaceLogs?: boolean } = {}): DocChunk[] {
  const trimmedTitle = title.trim()
  const body = rawBody ?? ""
  const cleanSlice = (slice: string) => (opts.isWorkspaceLogs ? stripWorkspaceLogEchoLines(slice) : slice).trim()

  if (!body.length) {
    if (!trimmedTitle) return []
    return [
      {
        chunkIndex: 0,
        charStart: 0,
        charEnd: 0,
        lineStart: 1,
        lineEnd: 1,
        contentSha256: chunkContentHash(trimmedTitle, ""),
        cleanedSlice: "",
      },
    ]
  }

  const lineStarts = buildLineStarts(body)
  type Span = { start: number; end: number }
  const atoms: Span[] = []
  const pushSpan = (start: number, end: number) => {
    if (end <= start) return
    if (end - start <= CHUNK_TARGET_CHARS) {
      atoms.push({ start, end })
      return
    }
    let pos = start
    while (pos < end) {
      const nl = body.indexOf("\n", pos)
      const segEnd = nl >= 0 && nl < end ? nl + 1 : end
      if (segEnd - pos <= CHUNK_TARGET_CHARS) {
        atoms.push({ start: pos, end: segEnd })
      } else {
        const step = Math.max(100, CHUNK_TARGET_CHARS - CHUNK_OVERLAP_CHARS)
        for (let p = pos; p < segEnd;) {
          const s = safeSliceStart(body, p)
          const rawEnd = Math.min(segEnd, s + CHUNK_TARGET_CHARS)
          const e = rawEnd < segEnd ? safeSliceEnd(body, rawEnd, s) : segEnd
          if (e > s) atoms.push({ start: s, end: e })
          if (e >= segEnd) break
          p = Math.max(s + 1, p + step)
        }
      }
      pos = segEnd
    }
  }

  let cursor = 0
  while (cursor < body.length) {
    const sep = body.indexOf("\n\n", cursor)
    if (sep < 0) {
      pushSpan(cursor, body.length)
      break
    }
    pushSpan(cursor, sep + 2)
    cursor = sep + 2
  }

  const rawChunks: Omit<DocChunk, "chunkIndex">[] = []
  let i = 0
  while (i < atoms.length) {
    const startOffset = atoms[i]!.start
    let endOffset = atoms[i]!.end
    let j = i + 1
    while (j < atoms.length && atoms[j]!.end - startOffset <= CHUNK_TARGET_CHARS) {
      endOffset = atoms[j]!.end
      j++
    }
    const cleaned = cleanSlice(body.slice(startOffset, endOffset))
    if (cleaned.length > 0) {
      rawChunks.push({
        charStart: startOffset,
        charEnd: endOffset,
        lineStart: offsetToLine(lineStarts, startOffset),
        lineEnd: offsetToLine(lineStarts, Math.max(startOffset, endOffset - 1)),
        contentSha256: chunkContentHash(trimmedTitle, cleaned),
        cleanedSlice: cleaned,
      })
    }
    if (j >= atoms.length) break
    let nextI = j
    const overlapTarget = Math.max(startOffset + 1, endOffset - CHUNK_OVERLAP_CHARS)
    let k = j - 1
    while (k > i && atoms[k]!.start >= overlapTarget) {
      nextI = k
      k--
    }
    if (nextI === i) nextI = j
    i = nextI
  }

  if (!rawChunks.length) {
    if (!trimmedTitle) return []
    return [
      {
        chunkIndex: 0,
        charStart: 0,
        charEnd: 0,
        lineStart: 1,
        lineEnd: 1,
        contentSha256: chunkContentHash(trimmedTitle, ""),
        cleanedSlice: "",
      },
    ]
  }

  const bounded = rawChunks.length > MAX_CHUNKS_PER_DOC ? [...rawChunks.slice(0, HEAD_CHUNKS_CAP), ...rawChunks.slice(-TAIL_CHUNKS_CAP)] : rawChunks
  return bounded.map((chunk, chunkIndex) => ({ ...chunk, chunkIndex }))
}

function isMinifiedJsonBody(body: string): boolean {
  const text = body.replace(/^\uFEFF/, "")
  const trimmed = text.trimStart()
  if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return false
  return prettyJson(text) !== text
}

export type SnippetResult = { snippet: string; lines?: string }

export function extractLineNumberedSnippets(
  rawBody: string,
  highlights: string[],
  opts: {
    title?: string
    isWorkspaceLogs?: boolean
    winningChunk?: { charStart: number; charEnd: number; lineStart: number; lineEnd: number }
  } = {},
): SnippetResult {
  const body = rawBody ?? ""
  if (!body.trim()) {
    return { snippet: (opts.title ?? "").trim().slice(0, 260) }
  }
  const omitLines = isMinifiedJsonBody(body)
  const lineStarts = buildLineStarts(body)

  const echoRanges: [number, number][] = []
  if (opts.isWorkspaceLogs) {
    for (let li = 0; li < lineStarts.length; li++) {
      const s = lineStarts[li]!
      const e = li + 1 < lineStarts.length ? lineStarts[li + 1]! : body.length
      if (ECHO_LINE_RE.test(body.slice(s, e))) echoRanges.push([s, e])
    }
  }
  const inEcho = (pos: number) => echoRanges.some(([s, e]) => pos >= s && pos < e)

  const foldedBody = fold(body)
  const terms = [
    ...new Set(
      highlights
        .flatMap((h) => {
          const f = fold(h.normalize("NFKC")).trim()
          const k = normalizeKatakana(f)
          const rawF = fold(h).trim()
          return [rawF, f, k].filter(Boolean)
        })
        .filter((t) => t.length >= 1 && !EN_STOPWORDS.has(t) && !JA_STOPWORDS.has(t)),
    ),
  ]

  const positions: { pos: number; term: string }[] = []
  for (const term of terms) {
    let idx = foldedBody.indexOf(term)
    let count = 0
    while (idx >= 0 && count < 8) {
      if (!inEcho(idx)) {
        positions.push({ pos: idx, term })
        count++
      }
      idx = foldedBody.indexOf(term, idx + Math.max(1, term.length))
    }
  }

  type Fragment = { start: number; end: number; lineStart: number; lineEnd: number; text: string }
  const fragments: Fragment[] = []
  const WINDOW = 240

  const makeFragment = (start: number, end: number): Fragment | null => {
    let s = safeSliceStart(body, Math.max(0, start))
    let e = safeSliceEnd(body, Math.min(body.length, end), s)
    if (echoRanges.length) {
      for (const [rs, re] of echoRanges) {
        if (s >= rs && s < re) s = re
      }
      for (let idx = echoRanges.length - 1; idx >= 0; idx--) {
        const [rs, re] = echoRanges[idx]!
        if (e > rs && e <= re) e = rs
      }
      if (e <= s) return null
    }
    let slice = body.slice(s, e)
    if (opts.isWorkspaceLogs) slice = stripWorkspaceLogEchoLines(slice)
    const compact = slice.replace(/\s+/g, " ").trim()
    if (!compact) return null
    const lineStart = offsetToLine(lineStarts, s)
    const lineEnd = offsetToLine(lineStarts, Math.max(s, e - 1))
    const prefix = omitLines ? "" : `[L${lineStart}-L${lineEnd}] `
    return {
      start: s,
      end: e,
      lineStart,
      lineEnd,
      text: `${prefix}${s > 0 ? "..." : ""}${compact}${e < body.length ? "..." : ""}`,
    }
  }

  if (positions.length > 0) {
    let bestScore = -1
    let bestCenter = positions[0]!.pos
    for (const p of positions) {
      const winStart = Math.max(0, p.pos - 80)
      const winEnd = p.pos + WINDOW
      const distinct = new Set<string>()
      for (const q of positions) {
        if (q.pos >= winStart && q.pos <= winEnd) distinct.add(q.term)
      }
      if (distinct.size > bestScore) {
        bestScore = distinct.size
        bestCenter = p.pos
      }
    }
    const winStart = Math.max(0, bestCenter - 80)
    const frag = makeFragment(winStart, winStart + WINDOW + 40)
    if (frag) fragments.push(frag)
  }

  if (opts.winningChunk && opts.winningChunk.charEnd > opts.winningChunk.charStart) {
    const chunk = opts.winningChunk
    const overlaps = fragments.some((f) => !(chunk.charEnd <= f.start || chunk.charStart >= f.end) || Math.abs(f.start - chunk.charStart) < 260)
    if (!overlaps) {
      const frag = makeFragment(chunk.charStart, Math.min(chunk.charEnd, chunk.charStart + 260))
      if (frag) fragments.push(frag)
    }
  }

  if (!fragments.length) {
    const firstNonEcho = lineStarts.find((s) => !inEcho(s)) ?? 0
    const frag = makeFragment(firstNonEcho, firstNonEcho + 260)
    if (frag) fragments.push(frag)
  }

  if (!fragments.length) return { snippet: (opts.title ?? "").trim().slice(0, 260) }
  const primary = fragments[0]!
  return {
    snippet: fragments
      .slice(0, 2)
      .map((f) => f.text)
      .join(" | "),
    ...(omitLines ? {} : { lines: `${primary.lineStart}-${primary.lineEnd}` }),
  }
}

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const ISO_TS_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2})$/i

function validCalendarDate(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1 || d > 31) return false
  const dt = new Date(0)
  dt.setUTCFullYear(y, m - 1, d)
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d
}

function parseStrictIsoTimestamp(trimmed: string): string | null {
  const iso = ISO_TS_RE.exec(trimmed)
  if (!iso) return null
  const [y, m, d, hh, mm, ss] = [Number(iso[1]), Number(iso[2]), Number(iso[3]), Number(iso[4]), Number(iso[5]), iso[6] ? Number(iso[6]) : 0]
  if (!validCalendarDate(y, m, d) || hh > 23 || mm > 59 || ss > 59) return null
  let tz = iso[8]!.toUpperCase()
  if (tz !== "Z") {
    const clean = tz.replace(":", "")
    const oh = Number(clean.slice(1, 3))
    const om = Number(clean.slice(3, 5))
    if (oh > 23 || om > 59) return null
    tz = `${clean[0]}${clean.slice(1, 3)}:${clean.slice(3, 5)}`
  }
  const frac = iso[7] ? `.${iso[7].slice(0, 3).padEnd(3, "0")}` : ".000"
  const canonical = `${iso[1]}-${iso[2]}-${iso[3]}T${iso[4]}:${iso[5]}:${String(ss).padStart(2, "0")}${frac}${tz}`
  const parsed = new Date(canonical)
  if (Number.isNaN(parsed.getTime())) return null
  const utc = parsed.toISOString()
  return /^\d{4}-/.test(utc) ? utc : null
}

export function normalizeDocTs(value: string, mode: "strict" | "lenient"): string {
  const trimmed = value.trim()
  if (!trimmed) return ""
  const dateOnly = DATE_ONLY_RE.exec(trimmed)
  if (dateOnly) {
    const [y, m, d] = [Number(dateOnly[1]), Number(dateOnly[2]), Number(dateOnly[3])]
    if (!validCalendarDate(y, m, d)) {
      if (mode === "strict") throw invalid("ts must be a valid ISO-8601 date or timestamp such as 2026-01-31T09:00:00Z.")
      return ""
    }
    return `${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}T00:00:00.000Z`
  }
  const parsed = parseStrictIsoTimestamp(trimmed)
  if (!parsed) {
    if (mode === "strict") throw invalid("ts must be a date and time such as 2026-01-31T09:00:00Z.")
    return ""
  }
  return parsed
}

export function normalizeSearchBound(name: "since" | "until", value: string): string {
  const trimmed = value.trim()
  const dateOnly = DATE_ONLY_RE.exec(trimmed)
  if (dateOnly) {
    const [y, m, d] = [Number(dateOnly[1]), Number(dateOnly[2]), Number(dateOnly[3])]
    if (!validCalendarDate(y, m, d)) throw invalid(`${name} must be a date and time such as 2026-01-31 or 2026-01-31T09:00:00Z.`)
    return name === "since" ? `${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}T00:00:00.000Z` : `${dateOnly[1]}-${dateOnly[2]}-${dateOnly[3]}T23:59:59.999Z`
  }
  const parsed = parseStrictIsoTimestamp(trimmed)
  if (!parsed) throw invalid(`${name} must be a date and time such as 2026-01-31 or 2026-01-31T09:00:00Z.`)
  return parsed
}
