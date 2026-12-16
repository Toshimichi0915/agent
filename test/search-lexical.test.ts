import { expect, test } from "vitest"

import { dataSourceSearch } from "../src/daemon/core/broker.ts"
import {
  createDataSource,
  deleteDataSource,
  deleteDocument,
  discardDocuments,
  getDataSource,
  searchDocuments,
  upsertDocument,
} from "../src/daemon/core/data-sources.ts"
import { buildSessionSummary } from "../src/daemon/core/logs.ts"
import { setResourceEnabled } from "../src/daemon/core/resources.ts"
import { chunkDocument, MAX_CHUNKS_PER_DOC, parseSearchQuery } from "../src/daemon/core/search-text.ts"
import { getSession } from "../src/daemon/core/sessions.ts"
import { deleteWorkspace } from "../src/daemon/core/workspaces.ts"
import { addSession, world } from "./helpers.ts"

function makePush(w: ReturnType<typeof world>, name: string) {
  const { id } = createDataSource(w.ctx, w.root, {
    kind: "push",
    name,
    integrationId: null,
    confidentiality: "PUBLIC",
    integrity: "CLEAN",
    sourceConfig: "{}",
    acl: [],
  })
  setResourceEnabled(w.ctx, w.alice, w.teamWs, "data_source", id, true)
  return { id, ds: () => getDataSource(w.ctx, id)! }
}

test("Japanese inflection lemmatization, katakana long-vowel normalization and code identifiers match cleanly", () => {
  const w = world()
  const { id, ds } = makePush(w, "docs")
  upsertDocument(w.ctx, ds(), {
    docId: "ja-verb",
    title: "通知が被る不具合",
    body: "デプロイ後に通知が被る問題とサーバ再起動の手順を記載。",
  })
  upsertDocument(w.ctx, ds(), {
    docId: "code-id",
    title: "Hydration timeout",
    body: "Error err_quota_0% occurred in useSessionHydration after 1500ms on v2.14.0-rc.3.",
  })

  expect(searchDocuments(w.ctx, [id], { q: "通知 被っている サーバー" }).map((h) => h.docId)).toEqual(["ja-verb"])
  expect(searchDocuments(w.ctx, [id], { q: "err_quota_0%" }).map((h) => h.docId)).toEqual(["code-id"])
  expect(searchDocuments(w.ctx, [id], { q: "v2.14.0-rc.3" }).map((h) => h.docId)).toEqual(["code-id"])
  expect(searchDocuments(w.ctx, [id], { q: "session hydration 1500ms" }).map((h) => h.docId)).toEqual(["code-id"])
})

test("query parser binds OR tighter than implicit AND, enforces exclusions, preserves -1/--flag and rejects pure exclusions", () => {
  const w = world()
  const { id, ds } = makePush(w, "ops")
  upsertDocument(w.ctx, ds(), { docId: "match", title: "デプロイ切り戻し手順", body: "rollback procedure with --no-verify and exit code -1" })
  upsertDocument(w.ctx, ds(), { docId: "excluded", title: "デプロイ切り戻しドラフト", body: "rollback draft experimental" })
  upsertDocument(w.ctx, ds(), { docId: "half", title: "デプロイ完了", body: "deploy finished" })

  expect(() => parseSearchQuery("-draft -old")).toThrow(/at least one/i)

  const hits = searchDocuments(w.ctx, [id], { q: "deploy OR デプロイ rollback OR 切り戻し -draft -ドラフト" })
  expect(hits.map((h) => h.docId)).toEqual(["match"])

  const flagHits = searchDocuments(w.ctx, [id], { q: "--no-verify -1" })
  expect(flagHits.map((h) => h.docId)).toEqual(["match"])
})

test("author filter folds Unicode case, date bounds normalize offsets/dates and exclude empty timestamps", () => {
  const w = world()
  const { id, ds } = makePush(w, "notes")
  upsertDocument(w.ctx, ds(), { docId: "d1", author: "Åsa", ts: "2026-03-10T23:30:00+02:00", body: "release checklist" })
  upsertDocument(w.ctx, ds(), { docId: "d2", author: "bob", ts: "2026-03-11T12:00:00Z", body: "release checklist" })
  upsertDocument(w.ctx, ds(), { docId: "notimestamp", author: "Åsa", ts: "", body: "release checklist" })

  expect(searchDocuments(w.ctx, [id], { q: "release", author: "åsa" }).map((h) => h.docId)).toEqual(["d1", "notimestamp"])
  expect(searchDocuments(w.ctx, [id], { q: "release", since: "2026-03-10", until: "2026-03-10" }).map((h) => h.docId)).toEqual(["d1"])
  expect(searchDocuments(w.ctx, [id], { q: "release", since: "2026-03-11" }).map((h) => h.docId)).toEqual(["d2"])
  expect(() => searchDocuments(w.ctx, [id], { q: "release", since: "2026-03-12", until: "2026-03-10" })).toThrow(/since/)
  expect(() => upsertDocument(w.ctx, ds(), { docId: "bad-ts", ts: "not-a-timestamp", body: "hi" })).toThrow(/ts must be/)
})

test("soft-AND cascade falls back through partial quorum, relaxed high-DF guard and short-token LIKE without cross-DOF leakage", () => {
  const w = world()
  const big = makePush(w, "noisy-logs")
  const small = makePush(w, "curated")
  for (let i = 0; i < 25; i++) {
    upsertDocument(w.ctx, big.ds(), { docId: `log-${i}`, title: `Run ${i}`, body: "routine heartbeat quartzcheck ok" })
  }
  upsertDocument(w.ctx, small.ds(), { docId: "guide", title: "Quartzcheck Guide", body: "How quartzcheck integrates with alerts." })

  const hits = searchDocuments(w.ctx, [big.id, small.id], { q: "quartzcheck nonexistentxyz" })
  expect(hits.map((h) => h.docId)).toEqual(["guide"])

  upsertDocument(w.ctx, small.ds(), { docId: "sym", title: "Operators", body: "Use :: for namespace resolution." })
  expect(searchDocuments(w.ctx, [small.id], { q: "::" }).map((h) => h.docId)).toEqual(["sym"])
})

test("snippets carry raw 1-based line numbers and omit lines on empty-body docs and minified single-line JSON", () => {
  const w = world()
  const { id, ds } = makePush(w, "snips")
  upsertDocument(w.ctx, ds(), {
    docId: "multiline",
    title: "Incident",
    body: `${"intro line\n".repeat(45)}needle_token_alpha found on line 46\n${"tail\n".repeat(10)}`,
  })
  upsertDocument(w.ctx, ds(), { docId: "title-only", title: "Needle_title_only", body: "" })
  upsertDocument(w.ctx, ds(), { docId: "mini-json", title: "Config", body: '{"needle_json_beta":true,"nested":{"k":1}}' })

  const [multi] = searchDocuments(w.ctx, [id], { q: "needle_token_alpha" })
  const [lineStart, lineEnd] = multi!.lines!.split("-").map(Number)
  expect(lineStart).toBeLessThanOrEqual(46)
  expect(lineEnd).toBeGreaterThanOrEqual(46)
  expect(multi!.snippet.startsWith(`[L${lineStart}-L${lineEnd}] `)).toBe(true)

  const [empty] = searchDocuments(w.ctx, [id], { q: "Needle_title_only" })
  expect(empty!.lines).toBeUndefined()
  expect(empty!.snippet).not.toContain("[L")

  const [jsonHit] = searchDocuments(w.ctx, [id], { q: "needle_json_beta" })
  expect(jsonHit!.lines).toBeUndefined()
  expect(jsonHit!.snippet).not.toContain("[L")
})

test("editing a document leaves zero ghost postings in data_source_terms_fts and all four deletion paths stay synced", async () => {
  const w = world()
  const { id, ds } = makePush(w, "sync-test")

  upsertDocument(w.ctx, ds(), { docId: "d1", title: "OldTitle", body: "obsolete_alpha_term only here" })
  expect(searchDocuments(w.ctx, [id], { q: "obsolete_alpha_term" }).map((h) => h.docId)).toEqual(["d1"])

  upsertDocument(w.ctx, ds(), { docId: "d1", title: "NewTitle", body: "fresh_beta_term replaced it" })
  expect(searchDocuments(w.ctx, [id], { q: "obsolete_alpha_term" })).toEqual([])
  expect(searchDocuments(w.ctx, [id], { q: "fresh_beta_term" }).map((h) => h.docId)).toEqual(["d1"])

  deleteDocument(w.ctx, id, "d1")
  expect(searchDocuments(w.ctx, [id], { q: "fresh_beta_term" })).toEqual([])

  upsertDocument(w.ctx, ds(), { docId: "d2", body: "discard_gamma_term" })
  discardDocuments(w.ctx, id)
  expect(w.ctx.db.all("SELECT rowid FROM data_source_terms_fts WHERE data_source_terms_fts MATCH '\"discard_gamma_term\"'")).toEqual([])

  upsertDocument(w.ctx, ds(), { docId: "d3", body: "delete_source_delta_term" })
  deleteDataSource(w.ctx, w.root, id)
  expect(w.ctx.db.all("SELECT rowid FROM data_source_terms_fts WHERE data_source_terms_fts MATCH '\"delete_source_delta_term\"'")).toEqual([])

  const wsLogId = w.ctx.db.get<{ id: string }>("SELECT id FROM data_sources WHERE owner_workspace_id = ?", w.teamWs)!.id
  upsertDocument(w.ctx, getDataSource(w.ctx, wsLogId)!, { docId: "s_1", body: "workspace_teardown_epsilon_term" })
  await deleteWorkspace(w.ctx, w.root, w.teamWs)
  expect(w.ctx.db.all("SELECT rowid FROM data_source_terms_fts WHERE data_source_terms_fts MATCH '\"workspace_teardown_epsilon_term\"'")).toEqual([])
})

test("chunker enforces MAX_CHUNKS_PER_DOC head+tail cap, surrogate safety, intra-DOF dedup only, and mode off stale cleanup", () => {
  const bigBody = Array.from({ length: 400 }, (_, i) => `Paragraph ${i}: ${"x".repeat(950)} 😀`).join("\n\n")
  const chunks = chunkDocument("Big", bigBody, { isWorkspaceLogs: false })
  expect(chunks.length).toBe(MAX_CHUNKS_PER_DOC)
  expect(chunks[0]!.lineStart).toBe(1)
  expect(chunks.at(-1)!.charEnd).toBe(bigBody.length)
  for (const c of chunks) {
    const startCode = bigBody.charCodeAt(c.charStart)
    const endPrev = bigBody.charCodeAt(c.charEnd - 1)
    expect(startCode >= 0xdc00 && startCode <= 0xdfff).toBe(false)
    expect(endPrev >= 0xd800 && endPrev <= 0xdbff).toBe(false)
  }

  const w = world()
  const a = makePush(w, "src-a")
  const b = makePush(w, "src-b")
  upsertDocument(w.ctx, a.ds(), { docId: "d1", title: "Shared", body: "Identical paragraph content" })
  const vec = Buffer.from(new Float32Array(768).fill(1 / Math.sqrt(768)).buffer)
  w.ctx.db.run("UPDATE data_source_chunks SET embedding = ?, embedding_model = 'local:embeddinggemma-300m@768' WHERE data_source_id = ?", vec, a.id)

  upsertDocument(w.ctx, b.ds(), { docId: "d1", title: "Shared", body: "Identical paragraph content" })
  const bChunk = w.ctx.db.get<{ embedding: Buffer | null }>("SELECT embedding FROM data_source_chunks WHERE data_source_id = ?", b.id)!
  expect(bChunk.embedding).toBeNull()

  upsertDocument(w.ctx, a.ds(), { docId: "d2", title: "Shared", body: "Identical paragraph content" })
  const a2Chunk = w.ctx.db.get<{ embedding: Buffer | null }>(
    "SELECT c.embedding FROM data_source_chunks c JOIN data_source_documents d ON d.id = c.doc_rowid WHERE d.data_source_id = ? AND d.doc_id = 'd2'",
    a.id,
  )!
  expect(a2Chunk.embedding).not.toBeNull()

  w.ctx.config.data_source_search.embedding.mode = "off"
  upsertDocument(w.ctx, a.ds(), { docId: "d1", title: "Shared", body: "Edited body while mode is off" })
  const d1Row = w.ctx.db.get<{ id: number; chunks_dirty: number }>(
    "SELECT id, chunks_dirty FROM data_source_documents WHERE data_source_id = ? AND doc_id = 'd1'",
    a.id,
  )!
  expect(d1Row.chunks_dirty).toBe(1)
  expect(w.ctx.db.all("SELECT 1 FROM data_source_chunks WHERE doc_rowid = ?", d1Row.id)).toEqual([])
  expect(
    w.ctx.db.all(
      "SELECT c.id FROM data_source_chunks c JOIN data_source_documents d ON d.id = c.doc_rowid WHERE d.data_source_id = ? AND d.doc_id = 'd2'",
      a.id,
    ),
  ).toHaveLength(1)
})

test("workspace_logs omits data_source_search calls from new summaries and strips legacy echo lines from search", async () => {
  const w = world()
  const sessionId = addSession(w.ctx, w.teamWs, { actor: w.alice })
  const session = getSession(w.ctx, sessionId)!
  const summary = buildSessionSummary(session, [
    { kind: "user_msg", payload: JSON.stringify({ text: "Check deployment status" }) },
    { kind: "tool_call", payload: JSON.stringify({ callId: "c1", name: "data_source_search", args: { q: "secret_echo_query_xyz" } }) },
    { kind: "tool_call", payload: JSON.stringify({ callId: "c2", name: "Grep", args: { pattern: "deploy" } }) },
    { kind: "assistant_msg", payload: JSON.stringify({ text: "All services healthy." }) },
  ])
  expect(summary).not.toContain("secret_echo_query_xyz")
  expect(summary).toContain("Action: Searched for deploy")

  const wsLogId = w.ctx.db.get<{ id: string }>("SELECT id FROM data_sources WHERE owner_workspace_id = ?", w.teamWs)!.id
  upsertDocument(w.ctx, getDataSource(w.ctx, wsLogId)!, {
    docId: "legacy_s1",
    title: "Old session",
    body: "User: check logs\nAction: Searched data sources for legacy_echo_only_token\nAgent: Nothing found.",
  })
  const searchRes = JSON.parse((await dataSourceSearch(w.ctx, sessionId, { q: "legacy_echo_only_token" })).text) as { hits: unknown[] }
  expect(searchRes.hits).toEqual([])
})
