import { readFileSync } from "node:fs"
import { join } from "node:path"

import { capText, looksBinary, PAGE_BYTES, pageLines, prettyJson } from "../../shared/exec.ts"
import type { Integrity } from "../../shared/model.ts"
import type { Ctx } from "../context.ts"
import type { SessionRow, SubagentRunRow, WorkspaceRow } from "../db/rows.ts"
import { scrubberOf } from "../engine/scrub.ts"
import { ApiError, invalid } from "../errors.ts"
import { recordAccess, sessionAuthorized } from "./access.ts"
import { getUser, isMember, usable } from "./acl.ts"
import { attachmentsOf, getDataSource, getDocument, type DataSourceRow, type SearchQuery } from "./data-sources.ts"
import {
  activeModelKey,
  buildSearchNote,
  computeBlpSafeTerms,
  computeMatchMode,
  fuseAndFormatHits,
  hasReadyChunksInScope,
  lexicalSearchDocuments,
  semanticKWayScan,
  type SemanticScanResult,
} from "./hybrid-search.ts"
import { piFlaggedWithCost, piWarning } from "./pi.ts"
import { getSession, isTerminal } from "./sessions.ts"
import type { Cost } from "./usage.ts"

export type BrokerImage = { mimeType: string; data: Buffer }
export type BrokerCallOpts = { signal?: AbortSignal; subagentRunId?: string }
export type BrokerResult = { text: string; image?: BrokerImage; public?: boolean; cost?: Cost }

const TEXT_MIME = /^(text\/|application\/(json|xml|yaml|x-yaml|javascript|x-ndjson|toml|sql)\b|application\/[^\s;]+\+json\b)/i
const TOOL_OUTPUT_CAP = 64 * 1024

const denied = (message: string) => new ApiError(403, "broker_denied", message)

function open(ctx: Ctx, sessionId: string, opts: BrokerCallOpts = {}): { session: SessionRow; w: WorkspaceRow; dataSources: DataSourceRow[] } {
  const session = getSession(ctx, sessionId)
  if (!session || isTerminal(session.status)) throw denied("This session is no longer active.")
  if (session.mode !== "plan") throw denied("Data sources can only be read in Plan mode.")
  const w = sessionAuthorized(ctx, session)
  if (!w) throw denied("Nobody with access to this workspace is driving this session any more.")
  if (opts.subagentRunId) {
    const run = ctx.db.get<SubagentRunRow>("SELECT * FROM subagent_runs WHERE id = ? AND session_id = ?", opts.subagentRunId, sessionId)
    if (!run || run.status !== "running" || run.mode !== "plan") throw denied("This subagent is no longer active.")
    if (!session.is_scheduled) {
      const actor = getUser(ctx, run.actor_user_id)
      if (!actor || actor.disabled || !isMember(ctx, actor.id, w) || session.current_actor_user_id !== run.actor_user_id) {
        throw denied("Nobody with access to this workspace is driving this subagent any more.")
      }
    }
  }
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

type Scanned = { dataSourceId: string; integrity: Integrity; text: string; flagged: boolean; cost: Cost }

const strictest = (dataSource: DataSourceRow, integrity: Integrity): Integrity => (dataSource.integrity === "TAINTED" ? "TAINTED" : integrity)

const hasCost = (cost: Cost) => cost.tokensIn > 0 || cost.tokensOut > 0 || cost.usd > 0

async function scan(ctx: Ctx, session: SessionRow, dataSource: DataSourceRow, content: Integrity, text: string, opts: BrokerCallOpts = {}): Promise<Scanned> {
  const integrity = strictest(dataSource, content)
  const res = await piFlaggedWithCost(ctx, {
    workspaceId: session.workspace_id,
    sessionId: session.id,
    subagentRunId: opts.subagentRunId,
    source: `data source ${dataSource.name}`,
    text,
    integrity,
    signal: opts.signal ?? ctx.runtime.turns.get(session.id)?.abort.signal,
  })
  return {
    dataSourceId: dataSource.id,
    integrity,
    text,
    flagged: res.flagged,
    cost: { tokensIn: res.tokensIn, tokensOut: res.tokensOut, usd: res.usd },
  }
}

function release(ctx: Ctx, sessionId: string, dataSource: DataSourceRow, scanned: Pick<Scanned, "integrity" | "flagged">): boolean {
  const integrity = strictest(dataSource, scanned.integrity)
  const flagged = scanned.flagged || integrity !== scanned.integrity
  recordAccess(ctx, sessionId, { kind: "data_source", ref: dataSource.id, confidentiality: dataSource.confidentiality, integrity, piFlagged: flagged })
  return flagged
}

const warning = (dataSource: DataSourceRow) => piWarning(`data source ${dataSource.name}`)

async function guarded(
  ctx: Ctx,
  session: SessionRow,
  dataSource: DataSourceRow,
  content: Integrity,
  text: string,
  opts: BrokerCallOpts = {},
): Promise<{ text: string; public: boolean; cost?: Cost }> {
  const scanned = await scan(ctx, session, dataSource, content, capText(scrubberOf(ctx, session.id).scrub(text)), opts)
  const current = open(ctx, session.id, opts).dataSources.find((d) => d.id === dataSource.id)
  if (!current) throw denied(`Data source "${dataSource.name}" is no longer available in this workspace.`)
  return {
    text: release(ctx, session.id, current, scanned) ? `${warning(current)}\n${scanned.text}` : scanned.text,
    public: current.confidentiality === "PUBLIC",
    ...(hasCost(scanned.cost) ? { cost: scanned.cost } : {}),
  }
}

export function dataSourceList(ctx: Ctx, sessionId: string, opts: BrokerCallOpts = {}): BrokerResult {
  const { dataSources } = open(ctx, sessionId, opts)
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

export async function dataSourceSearch(
  ctx: Ctx,
  sessionId: string,
  args: SearchQuery & { dataSourceId?: string },
  opts: BrokerCallOpts = {},
): Promise<BrokerResult> {
  const scope = () => {
    const { session, dataSources } = open(ctx, sessionId, opts)
    return { session, dataSources: args.dataSourceId ? [pick(dataSources, args.dataSourceId)] : dataSources }
  }
  let { session, dataSources } = scope()
  const dsIds = dataSources.map((d) => d.id)
  const lexical = lexicalSearchDocuments(ctx, dsIds, args)

  const totalCost: Cost = { tokensIn: 0, tokensOut: 0, usd: 0 }
  const modelKey = activeModelKey(ctx)
  const embMode = ctx.config.data_source_search.embedding.mode
  const filters = { author: lexical.author, since: lexical.since, until: lexical.until }
  const skipByStrongSignal = lexical.strongSignal && lexical.hits.length > 0
  let semantic: SemanticScanResult | null = null
  let queryEmbedSkippedReason: "lexical_only" | "backfilling" | "degraded" | null = null

  const canTrySemantic =
    embMode !== "off" &&
    !!modelKey &&
    !skipByStrongSignal &&
    dsIds.length > 0 &&
    lexical.parsed.positiveQueryText.length > 0 &&
    hasReadyChunksInScope(ctx, dsIds, modelKey, filters)

  if (canTrySemantic) {
    const signal = opts.signal ?? ctx.runtime.turns.get(session.id)?.abort.signal
    const embedded = await ctx.embeddings.embedQuery(lexical.parsed.positiveQueryText, {
      session,
      subagentRunId: opts.subagentRunId,
      signal,
    })
    if (embedded) {
      totalCost.tokensIn += embedded.cost.tokensIn
      totalCost.tokensOut += embedded.cost.tokensOut
      totalCost.usd += embedded.cost.usd
    } else {
      const st = ctx.embeddings.runtimeState()
      queryEmbedSkippedReason = st === "backfilling" ? "backfilling" : st === "lexical_only" ? "lexical_only" : "degraded"
    }

    const postEmbed = scope()
    session = postEmbed.session
    dataSources = postEmbed.dataSources
    const postEmbedIds = dataSources.map((d) => d.id)
    if (embedded && postEmbedIds.length > 0) {
      semantic = semanticKWayScan(ctx, postEmbedIds, modelKey, embedded.vector, filters, lexical.parsed)
      if (semantic.dimensionMismatch) {
        ctx.embeddings.resetMismatchedDimensionChunks(embedded.vector.byteLength)
      }
    }
  }

  const allowedAfterEmbed = new Set(dataSources.map((d) => d.id))
  const scrubber = scrubberOf(ctx, sessionId)
  const fused = fuseAndFormatHits(ctx, lexical, semantic, modelKey, allowedAfterEmbed, {
    scrub: (text) => scrubber.scrub(text),
  })
  const scrubbedHits = fused.hits

  const scannedByDs = new Map<string, Scanned>()
  let ranAsyncPi = false
  for (const dataSource of dataSources) {
    const mine = scrubbedHits.filter((hit) => hit.dataSourceId === dataSource.id)
    if (!mine.length) continue
    const contentIntegrity: Integrity = mine.some((hit) => hit.integrity === "TAINTED") ? "TAINTED" : "CLEAN"
    if (strictest(dataSource, contentIntegrity) === "TAINTED") ranAsyncPi = true
    const scanText = mine
      .map((hit) => `doc_id: ${scrubber.scrub(hit.docId)}\ntitle: ${hit.title}\nauthor: ${hit.author}\nts: ${hit.ts}\nsnippet: ${hit.snippet}`)
      .join("\n\n")
    const scanned = await scan(ctx, session, dataSource, contentIntegrity, scanText, opts)
    totalCost.tokensIn += scanned.cost.tokensIn
    totalCost.tokensOut += scanned.cost.tokensOut
    totalCost.usd += scanned.cost.usd
    scannedByDs.set(dataSource.id, scanned)
  }

  if (ranAsyncPi) {
    dataSources = scope().dataSources
  }

  const allowedMap = new Map(dataSources.map((d) => [d.id, d]))
  const survivingHits = scrubbedHits.filter((hit) => allowedMap.has(hit.dataSourceId))

  const warnings: string[] = []
  let allPublic = true
  const seenDs = new Set<string>()
  for (const hit of survivingHits) {
    if (seenDs.has(hit.dataSourceId)) continue
    seenDs.add(hit.dataSourceId)
    const current = allowedMap.get(hit.dataSourceId)!
    const scanned = scannedByDs.get(hit.dataSourceId)!
    if (release(ctx, sessionId, current, scanned)) warnings.push(warning(current))
    allPublic &&= current.confidentiality === "PUBLIC"
  }

  const matchMode = computeMatchMode(survivingHits)
  const { matchedTerms, unmatchedTerms } = computeBlpSafeTerms(lexical.parsed, survivingHits, lexical.docTokens)
  const scanCapped = fused.scanCapped && survivingHits.length > 0
  const note = buildSearchNote(ctx, { hitCount: survivingHits.length, scanCapped, queryEmbedSkippedReason })

  const payload = {
    hits: survivingHits.map((hit) => {
      const current = allowedMap.get(hit.dataSourceId)!
      return {
        data_source_id: hit.dataSourceId,
        data_source_name: scrubber.scrub(current.name),
        doc_id: scrubber.scrub(hit.docId),
        title: hit.title,
        author: hit.author,
        ts: hit.ts,
        integrity: strictest(current, hit.integrity),
        ...(hit.lines ? { lines: hit.lines } : {}),
        snippet: hit.snippet,
      }
    }),
    match_mode: matchMode,
    matched_terms: matchedTerms,
    unmatched_terms: unmatchedTerms,
    ...(note ? { note } : {}),
  }

  const warningPrefix = warnings.length ? scrubber.scrub(`${warnings.join("\n")}\n`) : ""
  const rawJson = scrubber.scrub(JSON.stringify(payload))
  const prefixBytes = Buffer.byteLength(warningPrefix)
  const body = prefixBytes + Buffer.byteLength(rawJson) <= TOOL_OUTPUT_CAP ? rawJson : capText(rawJson, 0, Math.max(1024, TOOL_OUTPUT_CAP - prefixBytes - 64))
  const text = `${warningPrefix}${body}`
  return {
    text,
    public: survivingHits.length > 0 && allPublic,
    ...(hasCost(totalCost) ? { cost: totalCost } : {}),
  }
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

export async function dataSourceRead(
  ctx: Ctx,
  sessionId: string,
  args: { dataSourceId: string; docId: string } & PageArgs,
  opts: BrokerCallOpts = {},
): Promise<BrokerResult> {
  checkBounds(args)
  const { session, dataSources } = open(ctx, sessionId, opts)
  const dataSource = pick(dataSources, args.dataSourceId)
  const doc = getDocument(ctx, dataSource.id, args.docId)
  if (!doc) throw new ApiError(404, "not_found", `Document "${args.docId}" was not found in ${dataSource.name}.`)
  const scrubber = scrubberOf(ctx, sessionId)
  const attachments = attachmentsOf(ctx, dataSource.id, doc.doc_id).map(
    (a) => `- attachment_id: ${a.id} (${a.filename}, ${a.mime_type}, ${a.size_bytes} bytes)`,
  )
  const view = paged(scrubber.scrub(prettyJson(scrubber.scrub(doc.body.replace(/^\uFEFF/, "")))), args, "data_source_read", "(empty document)")
  const header = [`title: ${doc.title}`, `author: ${doc.author}`, `ts: ${doc.ts}`, view.range, ...(attachments.length ? ["attachments:", ...attachments] : [])]
  return guarded(ctx, session, dataSource, doc.integrity, `${header.join("\n")}\n\n${view.text}`, opts)
}

export async function dataSourceReadAttachment(
  ctx: Ctx,
  sessionId: string,
  args: { dataSourceId: string; docId: string; attachmentId: string } & PageArgs,
  opts: BrokerCallOpts = {},
): Promise<BrokerResult> {
  checkBounds(args)
  const { session, dataSources } = open(ctx, sessionId, opts)
  const dataSource = pick(dataSources, args.dataSourceId)
  const doc = getDocument(ctx, dataSource.id, args.docId)
  const attachment = doc && attachmentsOf(ctx, dataSource.id, doc.doc_id).find((a) => a.id === args.attachmentId)
  if (!doc || !attachment) throw new ApiError(404, "not_found", "That attachment was not found.")
  const about = `filename: ${attachment.filename}\nmime_type: ${attachment.mime_type}\nsize_bytes: ${attachment.size_bytes}`
  const data = readFileSync(join(ctx.paths.dataSourceBlobs, attachment.blob_path))

  if (/^image\//i.test(attachment.mime_type))
    return { ...(await guarded(ctx, session, dataSource, doc.integrity, about, opts)), image: { mimeType: attachment.mime_type.toLowerCase(), data } }
  const isText = TEXT_MIME.test(attachment.mime_type) && !looksBinary(data)
  if (!isText) return guarded(ctx, session, dataSource, doc.integrity, `${about}\n(Binary attachment: its content can't be shown.)`, opts)
  const scrubber = scrubberOf(ctx, sessionId)
  const view = paged(
    scrubber.scrub(prettyJson(scrubber.scrub(data.toString("utf8").replace(/^\uFEFF/, "")), attachment.mime_type)),
    args,
    "data_source_read_attachment",
    "(empty attachment)",
  )
  return guarded(ctx, session, dataSource, doc.integrity, `${about}\n${view.range}\n\n${view.text}`, opts)
}
