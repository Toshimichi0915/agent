import { expect, test } from "vitest"

import { dataSourceSearch } from "../src/daemon/core/broker.ts"
import { createDataSource, getDataSource, upsertDocument } from "../src/daemon/core/data-sources.ts"
import { vectorToBlob } from "../src/daemon/core/embedding-presets.ts"
import { setResourceEnabled } from "../src/daemon/core/resources.ts"
import { appendEvent, getSession } from "../src/daemon/core/sessions.ts"
import { newId, nowIso } from "../src/daemon/crypto.ts"
import { urlGiven } from "../src/daemon/engine/classifier.ts"
import { addSession, world } from "./helpers.ts"
import { fakeLlm } from "./platform.ts"

const MODEL_KEY = "local:embeddinggemma-300m@768"

function unitVec(axis: number, extra: Record<number, number> = {}): Float32Array {
  const v = new Float32Array(768)
  v[axis] = 1
  for (const [k, val] of Object.entries(extra)) v[Number(k)] = val
  let norm = 0
  for (const x of v) norm += x * x
  norm = Math.sqrt(norm)
  for (let i = 0; i < v.length; i++) v[i] = v[i]! / norm
  return v
}

function makeSource(w: ReturnType<typeof world>, name: string, opts: { confidentiality?: "PUBLIC" | "PRIVATE"; integrity?: "CLEAN" | "TAINTED" } = {}) {
  const conf = opts.confidentiality ?? "PRIVATE"
  const { id } = createDataSource(w.ctx, w.root, {
    kind: "push",
    name,
    integrationId: null,
    confidentiality: conf,
    integrity: opts.integrity ?? "CLEAN",
    sourceConfig: "{}",
    acl: conf === "PUBLIC" ? [] : [{ kind: "group", id: w.team }],
  })
  setResourceEnabled(w.ctx, w.alice, w.teamWs, "data_source", id, true)
  return { id, ds: () => getDataSource(w.ctx, id)! }
}

function setDocVec(w: ReturnType<typeof world>, dataSourceId: string, docId: string, vec: Float32Array): void {
  const doc = w.ctx.db.get<{ id: number }>("SELECT id FROM data_source_documents WHERE data_source_id = ? AND doc_id = ?", dataSourceId, docId)!
  w.ctx.db.run("UPDATE data_source_chunks SET embedding = ?, embedding_model = ? WHERE doc_rowid = ?", vectorToBlob(vec), MODEL_KEY, doc.id)
}

test("strong-signal lexical matches and zero-ready-chunk scopes both bypass query embedding completely", async () => {
  const w = world()
  const src = makeSource(w, "docs", { confidentiality: "PUBLIC", integrity: "CLEAN" })
  upsertDocument(w.ctx, src.ds(), { docId: "d1", title: "Canary Deploy", body: "Step-by-step canary deploy runbook." })
  const session = addSession(w.ctx, w.teamWs, { actor: w.alice })

  let embedCalls = 0
  w.ctx.embed = async () => {
    embedCalls++
    return { vectors: [unitVec(0)] }
  }

  // Zero ready chunks in scope -> skips embedQuery even on miss
  const zeroChunks = JSON.parse((await dataSourceSearch(w.ctx, session, { q: "totally unrelated topic" })).text) as { hits: unknown[] }
  expect(zeroChunks.hits).toEqual([])
  expect(embedCalls).toBe(0)

  // Add ready vector, then run a 2-clause strong-signal lexical match -> still bypasses embedQuery
  setDocVec(w, src.id, "d1", unitVec(0))
  const strong = JSON.parse((await dataSourceSearch(w.ctx, session, { q: "canary deploy" })).text) as {
    hits: { doc_id: string }[]
    match_mode: string
  }
  expect(strong.hits.map((h) => h.doc_id)).toEqual(["d1"])
  expect(strong.match_mode).toBe("strict")
  expect(embedCalls).toBe(0)
})

test("per-DOF CROSS JOIN scan executes with zero TEMP B-TREE FOR ORDER BY even after ANALYZE", () => {
  const w = world()
  const src = makeSource(w, "docs", { confidentiality: "PUBLIC", integrity: "CLEAN" })
  for (let i = 0; i < 30; i++) {
    upsertDocument(w.ctx, src.ds(), { docId: `d-${i}`, ts: `2026-03-${String((i % 28) + 1).padStart(2, "0")}T00:00:00Z`, body: `doc ${i}` })
    setDocVec(w, src.id, `d-${i}`, unitVec(i % 4))
  }
  w.ctx.db.raw.exec("ANALYZE")

  const plan = w.ctx.db.all<{ detail: string }>(
    `EXPLAIN QUERY PLAN
     SELECT d.id AS doc_rowid, d.data_source_id, d.ts, c.char_start, c.char_end, c.line_start, c.line_end, c.embedding
     FROM data_source_documents d
     CROSS JOIN data_source_chunks c ON c.doc_rowid = d.id
     WHERE d.data_source_id = ? AND d.chunks_dirty = 0 AND c.embedding_model = ? AND c.embedding IS NOT NULL
     ORDER BY d.ts DESC, d.id DESC`,
    src.id,
    MODEL_KEY,
  )
  const text = plan.map((p) => p.detail).join("\n")
  expect(text).not.toMatch(/TEMP B-TREE/i)
  expect(text).toMatch(/data_source_documents_ds_ts/)
})

test("hybrid RRF applies semantic cutoffs, drops semantically-evaluated below-cutoff Tier 3 docs, and retains unembedded Tier 3 fallbacks below semantic hits", async () => {
  const w = world()
  const src = makeSource(w, "kb", { confidentiality: "PUBLIC", integrity: "CLEAN" })
  upsertDocument(w.ctx, src.ds(), { docId: "sem-winner", title: "Container crash", body: "OOMKilled pod recovery guide" })
  upsertDocument(w.ctx, src.ds(), { docId: "tier3-embedded-irrelevant", title: "Random", body: "Mentioned container once in passing" })
  upsertDocument(w.ctx, src.ds(), { docId: "tier3-unembedded", title: "Fresh note", body: "Container network bridge note" })

  setDocVec(w, src.id, "sem-winner", unitVec(0))
  setDocVec(w, src.id, "tier3-embedded-irrelevant", unitVec(1))
  // tier3-unembedded intentionally left without embedding

  w.ctx.embed = async () => ({ vectors: [unitVec(0)] })
  const session = addSession(w.ctx, w.teamWs, { actor: w.alice })

  const res = JSON.parse((await dataSourceSearch(w.ctx, session, { q: "container nonexistentword" })).text) as {
    hits: { doc_id: string }[]
    match_mode: string
  }
  expect(res.match_mode).toBe("hybrid")
  expect(res.hits.map((h) => h.doc_id)).toEqual(["sem-winner", "tier3-unembedded"])
})

test("post-embedQuery revocation filters pre-await CLEAN PRIVATE hits and rejects revoked explicit data_source_id uniformly", async () => {
  const w = world()
  const priv = makeSource(w, "secret-wiki", { confidentiality: "PRIVATE", integrity: "CLEAN" })
  const pub = makeSource(w, "public-docs", { confidentiality: "PUBLIC", integrity: "CLEAN" })
  upsertDocument(w.ctx, priv.ds(), { docId: "p1", title: "Secret", body: "alpha_only_lexical note" })
  upsertDocument(w.ctx, pub.ds(), { docId: "g1", title: "Public", body: "totally unrelated public text" })
  setDocVec(w, priv.id, "p1", unitVec(1))
  setDocVec(w, pub.id, "g1", unitVec(0))

  const session = addSession(w.ctx, w.teamWs, { actor: w.alice })
  w.ctx.embed = async () => {
    setResourceEnabled(w.ctx, w.alice, w.teamWs, "data_source", priv.id, false)
    return { vectors: [unitVec(0)] }
  }

  // Unscoped search: pre-await CLEAN PRIVATE lexical hit is dropped after embedQuery without ever running PI!
  const unscoped = await dataSourceSearch(w.ctx, session, { q: "alpha_only_lexical missingterm" })
  const parsed = JSON.parse(unscoped.text) as { hits: { doc_id: string }[]; match_mode: string }
  expect(parsed.hits.map((h) => h.doc_id)).toEqual(["g1"])
  expect(unscoped.public).toBe(true)
  expect(w.ctx.db.all("SELECT source_ref FROM session_accesses WHERE session_id = ?", session)).toEqual([{ source_ref: pub.id }])

  // Re-enable and test explicit dataSourceId revoked mid-embedQuery -> uniform broker_denied
  setResourceEnabled(w.ctx, w.alice, w.teamWs, "data_source", priv.id, true)
  await expect(dataSourceSearch(w.ctx, session, { q: "alpha_only_lexical missingterm", dataSourceId: priv.id })).rejects.toMatchObject({
    code: "broker_denied",
  })
})

test("Gate A urlGiven extracts URLs strictly from PUBLIC hits title/snippet and blocks URL smuggling via unmatched_terms or 0-hit results", async () => {
  const w = world()
  const pub = makeSource(w, "pub-kb", { confidentiality: "PUBLIC", integrity: "CLEAN" })
  const priv = makeSource(w, "priv-kb", { confidentiality: "PRIVATE", integrity: "CLEAN" })
  upsertDocument(w.ctx, pub.ds(), {
    docId: "guide",
    title: "Docs https://docs.example.com/start",
    body: "See https://docs.example.com/api for reference.",
  })
  upsertDocument(w.ctx, priv.ds(), {
    docId: "secret",
    title: "Internal",
    body: "Docs secret https://internal.example.com/leak",
  })

  const sessionId = addSession(w.ctx, w.teamWs, { actor: w.alice })
  const session = getSession(w.ctx, sessionId)!

  // 0-hit query containing attacker URL in q -> appears in unmatched_terms, MUST NOT be trusted by urlGiven
  const miss = await dataSourceSearch(w.ctx, sessionId, { q: "https://evil.example/exfil nonexistent_token_xyz" })
  expect(miss.public).toBe(false)
  appendEvent(w.ctx, session, "tool_result", { callId: "c1", name: "data_source_search", output: miss.text, public: miss.public })
  expect(urlGiven(w.ctx, session, "https://evil.example/exfil")).toBe(false)

  // All-PUBLIC hit where q ALSO contains an unmatched attacker URL -> PUBLIC hit URLs allowed, unmatched_terms URL blocked!
  const pubHit = await dataSourceSearch(w.ctx, sessionId, { dataSourceId: pub.id, q: "Docs OR https://evil.example/smuggled" })
  expect(pubHit.public).toBe(true)
  appendEvent(w.ctx, session, "tool_result", { callId: "c2", name: "data_source_search", output: pubHit.text, public: pubHit.public })
  expect(urlGiven(w.ctx, session, "https://docs.example.com/start")).toBe(true)
  expect(urlGiven(w.ctx, session, "https://docs.example.com/api")).toBe(true)
  expect(urlGiven(w.ctx, session, "https://evil.example/smuggled")).toBe(false)

  // Mixed PUBLIC + PRIVATE hit -> public is false, neither URL trusted from this result
  const mixed = await dataSourceSearch(w.ctx, sessionId, { q: "Docs" })
  expect(mixed.public).toBe(false)
  appendEvent(w.ctx, session, "tool_result", { callId: "c3", name: "data_source_search", output: mixed.text, public: mixed.public })
  expect(urlGiven(w.ctx, session, "https://internal.example.com/leak")).toBe(false)
})

test("Plan subagent checks subagent_runs.actor_user_id live and bills api embedding + PI costs without double-counting", async () => {
  const w = world()
  w.ctx.config.data_source_search.embedding = {
    mode: "api",
    provider: "openai",
    endpoint: null,
    model: "text-embedding-3-small",
    dimensions: 768,
    min_cosine: null,
    idle_unload_min: 15,
    auto_download: false,
  }
  const src = makeSource(w, "tickets", { confidentiality: "PRIVATE", integrity: "TAINTED" })
  upsertDocument(w.ctx, src.ds(), { docId: "t1", title: "Billing", body: "Customer invoice question" })
  const doc = w.ctx.db.get<{ id: number }>("SELECT id FROM data_source_documents WHERE data_source_id = ? AND doc_id = 't1'", src.id)!
  w.ctx.db.run(
    "UPDATE data_source_chunks SET embedding = ?, embedding_model = 'api:openai:text-embedding-3-small@768' WHERE doc_rowid = ?",
    vectorToBlob(unitVec(0)),
    doc.id,
  )

  const sessionId = addSession(w.ctx, w.teamWs, { actor: w.alice })
  const runId = newId("sr")
  const now = nowIso()
  w.ctx.db.run(
    `INSERT INTO subagent_runs (id, session_id, workspace_id, actor_user_id, created_parent_event_seq, last_parent_tool_call_id, execution_mode, mode, agent_name, description, prompt, cwd, model_tier, status, created, started, updated)
     VALUES (?, ?, ?, ?, 1, 'call_1', 'foreground', 'plan', 'explore', 'search tickets', 'find invoice', '.', 'fast', 'running', ?, ?, ?)`,
    runId,
    sessionId,
    w.teamWs,
    w.alice.id,
    now,
    now,
    now,
  )

  fakeLlm(w.ctx, "CLEAN")
  const origLlm = w.ctx.llm
  w.ctx.llm = async (call) => {
    const reply = await origLlm(call)
    return { ...reply, tokensIn: 50, tokensOut: 5, usd: 0.002 }
  }
  w.ctx.embed = async () => ({ vectors: [unitVec(0)], tokens: 20, usd: 0.001 })

  const res = await dataSourceSearch(w.ctx, sessionId, { q: "unrelated semantic query" }, { subagentRunId: runId })
  expect(res.cost).toEqual({ tokensIn: 70, tokensOut: 5, usd: 0.003 })
  const subRow = w.ctx.db.get<{ usage_usd: number }>("SELECT usage_usd FROM subagent_runs WHERE id = ?", runId)!
  expect(subRow.usage_usd).toBeCloseTo(0.003, 6)
  const sessRow = w.ctx.db.get<{ usage_usd: number }>("SELECT usage_usd FROM sessions WHERE id = ?", sessionId)!
  expect(sessRow.usage_usd).toBeCloseTo(0.003, 6)

  // If subagent actor mismatches session actor -> denied
  w.ctx.db.run("UPDATE subagent_runs SET actor_user_id = ? WHERE id = ?", w.bob.id, runId)
  await expect(dataSourceSearch(w.ctx, sessionId, { q: "invoice" }, { subagentRunId: runId })).rejects.toMatchObject({ code: "broker_denied" })
})
