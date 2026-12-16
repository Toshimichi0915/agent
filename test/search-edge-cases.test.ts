import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { dirname, join, resolve } from "node:path"
import { MockAgent, type Agent } from "undici"
import { afterEach, expect, test, vi } from "vitest"

import { configSchema } from "../src/daemon/config.ts"
import { dataSourceSearch } from "../src/daemon/core/broker.ts"
import { createDataSource, getDataSource, searchDocuments, upsertDocument, upsertDocumentAsync } from "../src/daemon/core/data-sources.ts"
import { setPaused } from "../src/daemon/core/egress.ts"
import { validateAndNormalizeVector, vectorToBlob } from "../src/daemon/core/embedding-presets.ts"
import { prefetchLocalPreset } from "../src/daemon/core/embeddings.ts"
import { setResourceEnabled } from "../src/daemon/core/resources.ts"
import { normalizeDocTs, parseSearchQuery, tokenizeForIndex, tokenizeForIndexAsync } from "../src/daemon/core/search-text.ts"
import { Db } from "../src/daemon/db/index.ts"
import { scrubberOf } from "../src/daemon/engine/scrub.ts"
import { setProvider } from "../src/daemon/llm/index.ts"
import { addSession, world } from "./helpers.ts"

const TMP_ROOT = resolve(import.meta.dirname, "../.tmp")
const CACHED_GEMMA = resolve(import.meta.dirname, "../.tmp/search-bench/hf-cache/onnx-community/embeddinggemma-300m-ONNX")
const MODEL_KEY = "local:embeddinggemma-300m@768"
const tempDirs: string[] = []
const servers: ReturnType<typeof createServer>[] = []

afterEach(() => {
  vi.useRealTimers()
  for (const s of servers.splice(0)) {
    s.closeAllConnections()
    s.close()
  }
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

function unitVec(weights: Record<number, number>): Float32Array {
  const v = new Float32Array(768)
  for (const [k, val] of Object.entries(weights)) v[Number(k)] = val
  let norm = 0
  for (const x of v) norm += x * x
  norm = Math.sqrt(norm)
  for (let i = 0; i < v.length; i++) v[i] = v[i]! / norm
  return v
}

function makePublicSource(w: ReturnType<typeof world>, name: string) {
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

function setDocVec(w: ReturnType<typeof world>, dataSourceId: string, docId: string, vec: Float32Array, modelKey = MODEL_KEY): void {
  const doc = w.ctx.db.get<{ id: number }>("SELECT id FROM data_source_documents WHERE data_source_id = ? AND doc_id = ?", dataSourceId, docId)!
  w.ctx.db.run("UPDATE data_source_chunks SET embedding = ?, embedding_model = ? WHERE doc_rowid = ?", vectorToBlob(vec), modelKey, doc.id)
}

test("new file-backed SQLite databases enable incremental auto_vacuum (PRAGMA auto_vacuum = 2)", () => {
  mkdirSync(TMP_ROOT, { recursive: true })
  const dir = mkdtempSync(join(TMP_ROOT, "review-av-"))
  tempDirs.push(dir)
  const db = new Db(join(dir, "hortusd.db"))
  try {
    expect(db.raw.pragma("auto_vacuum", { simple: true })).toBe(2)
  } finally {
    db.close()
  }
})

test("semantic search filters -exclude documents before computing topCosine and relativeDrop cutoff", async () => {
  const w = world()
  const src = makePublicSource(w, "ops")
  upsertDocument(w.ctx, src.ds(), { docId: "staging", title: "Staging rollback", body: "staging cluster deployment rollback guide" })
  upsertDocument(w.ctx, src.ds(), { docId: "prod", title: "Production rollback", body: "production cluster deployment rollback guide" })

  const queryVec = unitVec({ 0: 1 })
  setDocVec(w, src.id, "staging", unitVec({ 0: 0.99, 1: 0.14 }))
  setDocVec(w, src.id, "prod", unitVec({ 0: 0.8, 1: 0.6 }))

  w.ctx.embed = async () => ({ vectors: [queryVec] })
  const session = addSession(w.ctx, w.teamWs, { actor: w.alice })

  const res = JSON.parse((await dataSourceSearch(w.ctx, session, { q: "unmatched_semantic_phrase -staging" })).text) as {
    hits: { doc_id: string }[]
    match_mode: string
  }
  expect(res.hits.map((h) => h.doc_id)).toEqual(["prod"])
  expect(res.match_mode).toBe("semantic")
})

test("status reports stored embeddedChunks in off mode so API-mode users can see and purge stored embeddings", async () => {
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
  const src = makePublicSource(w, "api-kb")
  upsertDocument(w.ctx, src.ds(), { docId: "d1", body: "vectorized in api mode" })
  setDocVec(w, src.id, "d1", unitVec({ 0: 1 }), "api:openai:text-embedding-3-small@768")

  w.ctx.config.data_source_search.embedding.mode = "off"
  const st = w.ctx.embeddings.status()
  expect(st.mode).toBe("off")
  expect(st.cacheBytes).toBe(0)
  expect(st.embeddedChunks).toBe(1)
})

test("stopword-only queries fall back to FTS5 stopword clauses rather than raw substring LIKE", () => {
  const parsed = parseSearchQuery("in the")
  expect(parsed.clauses.length).toBe(2)
  expect(parsed.fallbackLikeGroups).toEqual([])

  const w = world()
  const src = makePublicSource(w, "words")
  upsertDocument(w.ctx, src.ds(), { docId: "exact", body: "stored in the vault" })
  upsertDocument(w.ctx, src.ds(), { docId: "substr-only", body: "login for other users" })

  const hits = searchDocuments(w.ctx, [src.id], { q: "in the" })
  expect(hits.map((h) => h.docId)).toEqual(["exact"])
})

test("FTS5 NOT pre-filter does not drop documents when exclusion term transforms under lemmatization or punctuation stripping", () => {
  const w = world()
  const src = makePublicSource(w, "excl")
  upsertDocument(w.ctx, src.ds(), { docId: "ja-base", title: "通知が被る問題", body: "通知が被る現象の調査" })
  upsertDocument(w.ctx, src.ds(), { docId: "ja-katakana", title: "サーバ再起動", body: "サーバ再起動手順" })
  upsertDocument(w.ctx, src.ds(), { docId: "underscore", title: "Billing review", body: "billing internal notes" })

  expect(searchDocuments(w.ctx, [src.id], { q: "通知 -被っている" }).map((h) => h.docId)).toEqual(["ja-base"])
  expect(searchDocuments(w.ctx, [src.id], { q: "再起動 -サーバー" }).map((h) => h.docId)).toEqual(["ja-katakana"])
  expect(searchDocuments(w.ctx, [src.id], { q: "billing -_internal" }).map((h) => h.docId)).toEqual(["underscore"])
})

test("non-phrase word matching does not falsely count substring occurrences inside longer words toward Tier 2 quorum or matched_terms", async () => {
  const w = world()
  const src = makePublicSource(w, "substr")
  upsertDocument(w.ctx, src.ds(), { docId: "d1", title: "Animals", body: "The category has a dog" })

  const session = addSession(w.ctx, w.teamWs, { actor: w.alice })
  const res = JSON.parse((await dataSourceSearch(w.ctx, session, { q: "cat dog zebra" })).text) as {
    hits: { doc_id: string }[]
    match_mode: string
    matched_terms: string[]
    unmatched_terms: string[]
  }
  expect(res.hits.map((h) => h.doc_id)).toEqual(["d1"])
  expect(res.match_mode).toBe("relaxed")
  expect(res.matched_terms).toEqual(["dog"])
  expect(res.unmatched_terms).toEqual(["cat", "zebra"])
})

test("multi-term short-token LIKE fallback does not drop OR clauses and match documents violating the OR clause", () => {
  const w = world()
  const src = makePublicSource(w, "or-like")
  upsertDocument(w.ctx, src.ds(), { docId: "d1", body: "appv2 unrelated text" })

  const hits = searchDocuments(w.ctx, [src.id], { q: "v2 nonexistent1 OR nonexistent2" })
  expect(hits).toEqual([])
})

test("pure-phrase OR clause is treated as strong-signal exact phrase and bypasses query embedding", async () => {
  const w = world()
  const src = makePublicSource(w, "phrases")
  for (let i = 0; i < 25; i++) {
    upsertDocument(w.ctx, src.ds(), { docId: `d-${i}`, body: `entry ${i}: error status recorded` })
    setDocVec(w, src.id, `d-${i}`, unitVec({ 0: 1 }))
  }

  let embedCalls = 0
  w.ctx.embed = async () => {
    embedCalls++
    return { vectors: [unitVec({ 0: 1 })] }
  }
  const session = addSession(w.ctx, w.teamWs, { actor: w.alice })
  const res = JSON.parse((await dataSourceSearch(w.ctx, session, { q: '"error status" OR "issue check"' })).text) as {
    hits: { doc_id: string }[]
    match_mode: string
  }
  expect(res.hits.length).toBeGreaterThan(0)
  expect(res.match_mode).toBe("strict")
  expect(embedCalls).toBe(0)
})

test("startup resets stale search_hash prefixes for lexical backfill", async () => {
  const w = world()
  const src = makePublicSource(w, "startup-hash")
  upsertDocument(w.ctx, src.ds(), { docId: "stale", body: "legacy tokenizer document" })
  w.ctx.db.run("UPDATE data_source_documents SET search_hash = 'v0:deadbeef' WHERE data_source_id = ? AND doc_id = 'stale'", src.id)

  w.ctx.embed = async ({ texts }) => ({ vectors: texts.map(() => unitVec({ 0: 1 })) })
  w.ctx.embeddings.start()
  await w.ctx.embeddings.drainNow()

  const row = w.ctx.db.get<{ search_hash: string }>("SELECT search_hash FROM data_source_documents WHERE data_source_id = ? AND doc_id = 'stale'", src.id)!
  expect(row.search_hash).toMatch(/^v1:/)
})

test("startup sweeps leftover *.tmp* files recursively under models/embeddings", async () => {
  const w = world()
  const staleTmp = join(w.ctx.paths.embeddingModels, "onnx-community", "embeddinggemma-300m-ONNX", "onnx", "model_q4.onnx_data.tmp-12345678")
  mkdirSync(join(w.ctx.paths.embeddingModels, "onnx-community", "embeddinggemma-300m-ONNX", "onnx"), { recursive: true })
  writeFileSync(staleTmp, "partial download bytes")

  w.ctx.embeddings.start()
  await w.ctx.embeddings.drainNow()

  expect(existsSync(staleTmp)).toBe(false)
})

test("aborting in-flight API embedding requests on network policy change does not increment embed_attempts or poison chunks", async () => {
  const w = world()
  let releaseRequest: (() => void) | null = null
  const inFlight = new Promise<void>((resolve) => {
    releaseRequest = resolve
  })
  let requestArrived!: () => void
  const arrived = new Promise<void>((resolve) => {
    requestArrived = resolve
  })

  const srv = createServer((_req, res) => {
    requestArrived()
    void inFlight.then(() => {
      if (!res.destroyed) res.writeHead(500).end("{}")
    })
  })
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve))
  servers.push(srv)
  const { port } = srv.address() as AddressInfo

  w.ctx.runtime.egressOverrides = { route: () => ({ host: "127.0.0.1", port }) }
  w.ctx.config.data_source_search.embedding = {
    mode: "api",
    provider: "custom-emb",
    endpoint: "http://151.101.1.1/v1/embeddings",
    model: "bge-test",
    dimensions: 64,
    min_cosine: null,
    idle_unload_min: 15,
    auto_download: false,
  }
  setProvider(w.ctx, "embedding:custom-emb", { apiKey: "secret-key" })

  const src = makePublicSource(w, "net-abort")
  upsertDocument(w.ctx, src.ds(), { docId: "d1", body: "chunk waiting for embed" })

  const drain = w.ctx.embeddings.drainNow()
  await arrived
  w.ctx.embeddings.abortApiRequests()
  releaseRequest!()
  await drain

  const chunk = w.ctx.db.get<{ embed_attempts: number; embed_error: string | null }>(
    "SELECT embed_attempts, embed_error FROM data_source_chunks WHERE data_source_id = ?",
    src.id,
  )!
  expect(chunk.embed_attempts).toBe(0)
  expect(chunk.embed_error).toBeNull()
})

test("empty data_source_search object defaults embedding configuration instead of throwing a Zod error", () => {
  const cfg = configSchema.parse({ data_source_search: {} })
  expect(cfg.data_source_search.embedding.mode).toBe("local")
  expect(cfg.data_source_search.embedding.model).toBe("embeddinggemma-300m")
})

test("prefetchLocalPreset follows HTTPS 302 redirects to CDN mirrors before verifying checksums", async () => {
  const w = world()
  w.ctx.config.workspaces.min_free_disk_mb = 0
  const agent = new MockAgent()
  agent.disableNetConnect()
  let cdnHits = 0

  agent
    .get("https://huggingface.co")
    .intercept({ path: /^\/onnx-community\/embeddinggemma-300m-ONNX\/resolve\/[^/]+\/config\.json$/, method: "GET" })
    .reply(302, "", { headers: { location: "https://cdn-lfs.hf.co/files/config.json" } })

  agent
    .get("https://cdn-lfs.hf.co")
    .intercept({ path: "/files/config.json", method: "GET" })
    .reply(() => {
      cdnHits++
      return { statusCode: 200, data: '{"wrong":"checksum"}' }
    })

  try {
    let thrown: unknown
    try {
      await prefetchLocalPreset(w.ctx.paths, w.ctx.config, { dispatcher: agent as unknown as Agent })
    } catch (error) {
      thrown = error
    }
    expect(cdnHits).toBe(1)
    expect((thrown as Error)?.message).toMatch(/checksum mismatch/i)
  } finally {
    await agent.close()
  }
})

test("dataSourceSearch scrubs session secrets before snippet slicing so secrets straddling the cut boundary do not leak", async () => {
  const w = world()
  const src = makePublicSource(w, "notes")
  const secret = "sk-live-supersecret-9876543210abcdef"
  const body = `deployment_check ${"x".repeat(165)}${secret} trailing context`
  upsertDocument(w.ctx, src.ds(), { docId: "d1", title: "Deploy log", body })

  const session = addSession(w.ctx, w.teamWs, { actor: w.alice })
  scrubberOf(w.ctx, session).add("API_TOKEN", [secret])

  const res = await dataSourceSearch(w.ctx, session, { q: "deployment_check" })
  expect(res.text).not.toContain("sk-live-supersecre")
  expect(res.text).toContain("[REDACTED:API_TOKEN]")
})

test("saving a valid API key while an old failing 401 batch is in flight does not drop the wake or stall indexing", async () => {
  const w = world()
  let reqCount = 0
  let releaseFirst!: () => void
  let arrivedResolve!: () => void
  const firstArrived = new Promise<void>((resolve) => {
    arrivedResolve = resolve
  })

  const srv = createServer((req, res) => {
    reqCount++
    let raw = ""
    req.on("data", (c) => (raw += c))
    req.on("end", () => {
      const parsed = JSON.parse(raw || "{}") as { input: string[] }
      if (req.headers.authorization === "Bearer old-bad-key") {
        arrivedResolve()
        void new Promise<void>((r) => {
          releaseFirst = r
        }).then(() => {
          if (!res.destroyed) res.writeHead(401, { "content-type": "application/json" }).end('{"error":"unauthorized"}')
        })
        return
      }
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          data: parsed.input.map((_, index) => ({ index, embedding: Array.from({ length: 64 }, (_v, i) => (i === 0 ? 1 : 0)) })),
          usage: { total_tokens: 10 },
        }),
      )
    })
  })
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r))
  servers.push(srv)
  const { port } = srv.address() as AddressInfo

  w.ctx.runtime.egressOverrides = { route: () => ({ host: "127.0.0.1", port }) }
  w.ctx.config.data_source_search.embedding = {
    mode: "api",
    provider: "custom-emb",
    endpoint: "http://151.101.1.1/v1/embeddings",
    model: "bge-test",
    dimensions: 64,
    min_cosine: null,
    idle_unload_min: 15,
    auto_download: false,
  }
  setProvider(w.ctx, "embedding:custom-emb", { apiKey: "old-bad-key" })

  const src = makePublicSource(w, "wake-race")
  upsertDocument(w.ctx, src.ds(), { docId: "d1", body: "needs embedding immediately after key fix" })

  w.ctx.embeddings.start()
  await firstArrived

  setProvider(w.ctx, "embedding:custom-emb", { apiKey: "new-good-key" })
  await new Promise<void>((r) => setTimeout(r, 20))
  releaseFirst()
  await new Promise<void>((r) => setTimeout(r, 150))

  expect(reqCount).toBeGreaterThanOrEqual(2)
  expect(w.ctx.embeddings.status().embeddedChunks).toBe(1)
  expect(w.ctx.embeddings.status().state).toBe("ready")
})

test("failed local model auto_download backs off instead of retrying every 2 seconds", async () => {
  vi.useFakeTimers()
  const w = world()
  w.ctx.config.data_source_search.embedding.auto_download = true
  w.ctx.config.workspaces.min_free_disk_mb = 0

  let attempts = 0
  const agent = new MockAgent()
  agent.disableNetConnect()
  agent
    .get("https://huggingface.co")
    .intercept({ path: /^\/onnx-community\/embeddinggemma-300m-ONNX\/resolve\//, method: "GET" })
    .reply(() => {
      attempts++
      return { statusCode: 503, data: "unavailable" }
    })
    .persist()
  w.ctx.runtime.dispatchers.set("none", agent as unknown as NonNullable<ReturnType<typeof w.ctx.runtime.dispatchers.get>>)

  const src = makePublicSource(w, "dl-backoff")
  upsertDocument(w.ctx, src.ds(), { docId: "d1", body: "triggers local model auto download" })

  try {
    w.ctx.embeddings.start()
    for (let i = 0; i < 6; i++) {
      await vi.advanceTimersByTimeAsync(2_000)
    }
    expect(attempts).toBeLessThanOrEqual(3)
  } finally {
    await w.ctx.embeddings.stop()
    await agent.close()
  }
})

test("Japanese phrases with stopwords match in OR queries, stopword-only Japanese queries match, and spaced particles are ignored alongside content words", () => {
  const w = world()
  const src = makePublicSource(w, "ja-phrases")
  upsertDocument(w.ctx, src.ds(), {
    docId: "d1",
    title: "ログイン手順",
    body: "ログインすることを確認した deploy production",
  })

  expect(searchDocuments(w.ctx, [src.id], { q: '"ログインすること" OR xy' }).map((h) => h.docId)).toEqual(["d1"])
  expect(searchDocuments(w.ctx, [src.id], { q: "すること" }).map((h) => h.docId)).toEqual(["d1"])
  expect(searchDocuments(w.ctx, [src.id], { q: "ログイン の 確認" }).map((h) => h.docId)).toEqual(["d1"])
})

test("matchesAllPhrases accepts phrase-OR-term hits when the non-phrase branch matches via lemmatization or code subparts", () => {
  const w = world()
  const src = makePublicSource(w, "phrase-or")
  upsertDocument(w.ctx, src.ds(), {
    docId: "ja-inflect",
    title: "UI修正",
    body: "ボタンが被っている問題を修正した",
  })
  upsertDocument(w.ctx, src.ds(), {
    docId: "code-split",
    title: "SSR notes",
    body: "Fix use session hydration timing in SSR",
  })

  expect(searchDocuments(w.ctx, [src.id], { q: '"zz" OR 被っている' }).map((h) => h.docId)).toEqual(["ja-inflect"])
  expect(searchDocuments(w.ctx, [src.id], { q: '"hydration mismatch" OR useSessionHydration' }).map((h) => h.docId)).toEqual(["code-split"])
})

test("auxiliary trigram substring hits report matched query terms in matched_terms instead of unmatched_terms", async () => {
  const w = world()
  const src = makePublicSource(w, "trigram-terms")
  upsertDocument(w.ctx, src.ds(), {
    docId: "d1",
    title: "Guide",
    body: "Configure webhook_endpoint_url and マイグレーション手順",
  })
  const session = addSession(w.ctx, w.teamWs, { actor: w.alice })

  const ascii = JSON.parse((await dataSourceSearch(w.ctx, session, { q: "endpoint_u" })).text) as {
    hits: { doc_id: string }[]
    match_mode: string
    matched_terms: string[]
    unmatched_terms: string[]
  }
  expect(ascii.hits.map((h) => h.doc_id)).toEqual(["d1"])
  expect(ascii.match_mode).toBe("strict")
  expect(ascii.matched_terms).toEqual(["endpoint_u"])
  expect(ascii.unmatched_terms).toEqual([])

  const ja = JSON.parse((await dataSourceSearch(w.ctx, session, { q: "マイグレ" })).text) as {
    hits: { doc_id: string }[]
    match_mode: string
    matched_terms: string[]
    unmatched_terms: string[]
  }
  expect(ja.hits.map((h) => h.doc_id)).toEqual(["d1"])
  expect(ja.matched_terms).toEqual(["マイグレ"])
  expect(ja.unmatched_terms).toEqual([])
})

test("mixed symbol phrase and alphanumeric term enforces the symbol phrase", () => {
  const w = world()
  const src = makePublicSource(w, "symbols")
  upsertDocument(w.ctx, src.ds(), { docId: "no-arrow", title: "Overview", body: "deployment pipeline overview" })
  upsertDocument(w.ctx, src.ds(), { docId: "with-arrow", title: "Flow", body: "deployment pipeline: build -> test -> prod" })

  const hits = searchDocuments(w.ctx, [src.id], { q: '"->" deployment' })
  expect(hits.map((h) => h.docId)).toEqual(["with-arrow"])
})

test("exclusion filtering preserves diacritic distinctions consistently across lexical search", () => {
  const w = world()
  const src = makePublicSource(w, "diacritics")
  upsertDocument(w.ctx, src.ds(), { docId: "cafe-doc", title: "Menu", body: "Espresso latte cappuccino served at the café" })

  const hits = searchDocuments(w.ctx, [src.id], { q: "espresso latte cappuccino -cafe" })
  expect(hits.map((h) => h.docId)).toEqual(["cafe-doc"])
})

test("dataSourceSearch scrubs secrets in doc_id and scrubs serialized JSON before 64 KB truncation", async () => {
  const w = world()
  const src = makePublicSource(w, "scrub-docid")
  const secret = "sk-live-supersecret-9876543210abcdef"
  const session = addSession(w.ctx, w.teamWs, { actor: w.alice })
  scrubberOf(w.ctx, session).add("API_TOKEN", [secret])

  upsertDocument(w.ctx, src.ds(), {
    docId: `https://api.example.com/hook?token=${secret}`,
    title: "Webhook config",
    body: "canary_docid_match body text",
  })
  const direct = await dataSourceSearch(w.ctx, session, { q: "canary_docid_match" })
  expect(direct.text).not.toContain(secret)
  expect(direct.text).toContain("[REDACTED:API_TOKEN]")

  const big = makePublicSource(w, "scrub-cap")
  for (let i = 0; i < 110; i++) {
    upsertDocument(w.ctx, big.ds(), {
      docId: `d${String(i).padStart(3, "0")}-${Array(12).fill(secret).join("-")}`,
      title: "t".repeat(260),
      body: "cap_boundary_needle",
    })
  }
  const bigRes = await dataSourceSearch(w.ctx, session, { dataSourceId: big.id, q: "cap_boundary_needle", limit: 100 })
  expect(bigRes.text).toContain("...[truncated")
  expect(bigRes.text).not.toMatch(/sk-live|supersecret|9876543210|abcdef/)
  expect(bigRes.text).toContain("[REDACTED:API_TOKEN]")
})

test("FTS5 Latin diacritic matches report ASCII terms in matched_terms and survive Tier 2 soft-AND and phrase-OR queries", async () => {
  const w = world()
  const src = makePublicSource(w, "diacritics-match")
  upsertDocument(w.ctx, src.ds(), { docId: "d1", title: "Menu", body: "Special café résumé guide" })
  const session = addSession(w.ctx, w.teamWs, { actor: w.alice })

  const tier1 = JSON.parse((await dataSourceSearch(w.ctx, session, { q: "cafe" })).text) as {
    hits: { doc_id: string }[]
    match_mode: string
    matched_terms: string[]
    unmatched_terms: string[]
  }
  expect(tier1.hits.map((h) => h.doc_id)).toEqual(["d1"])
  expect(tier1.match_mode).toBe("strict")
  expect(tier1.matched_terms).toEqual(["cafe"])
  expect(tier1.unmatched_terms).toEqual([])

  const tier2 = JSON.parse((await dataSourceSearch(w.ctx, session, { q: "cafe resume nonexistent" })).text) as {
    hits: { doc_id: string }[]
    match_mode: string
    matched_terms: string[]
  }
  expect(tier2.hits.map((h) => h.doc_id)).toEqual(["d1"])
  expect(tier2.match_mode).toBe("partial")
  expect(tier2.matched_terms).toEqual(["cafe", "resume"])

  expect(searchDocuments(w.ctx, [src.id], { q: '"zzz" OR cafe' }).map((h) => h.docId)).toEqual(["d1"])
})

test.skipIf(!existsSync(CACHED_GEMMA))(
  "stale local worker exit after idle unload does not abort a replacement worker's active query",
  async () => {
    const w = world()
    const target = join(w.ctx.paths.embeddingModels, "onnx-community", "embeddinggemma-300m-ONNX")
    mkdirSync(dirname(target), { recursive: true })
    symlinkSync(CACHED_GEMMA, target)
    w.ctx.config.data_source_search.embedding.idle_unload_min = 0.001

    const sessionId = addSession(w.ctx, w.teamWs, { actor: w.alice })
    const session = w.ctx.db.get<{ id: string; workspace_id: string; usage_usd: number; budget_usd: number }>(
      "SELECT id, workspace_id, usage_usd, budget_usd FROM sessions WHERE id = ?",
      sessionId,
    )!

    const first = await w.ctx.embeddings.embedQuery("initial warmup query", { session })
    expect(first).not.toBeNull()
    expect(w.ctx.embeddings.hasActiveWorker()).toBe(true)

    const deadline = Date.now() + 2_000
    while (w.ctx.embeddings.hasActiveWorker() && Date.now() < deadline) {
      await new Promise<void>((r) => setTimeout(r, 5))
    }
    expect(w.ctx.embeddings.hasActiveWorker()).toBe(false)

    const second = await w.ctx.embeddings.embedQuery("second query during worker1 exit", { session })
    expect(second).not.toBeNull()
  },
  60_000,
)

test("unspaced CJK + code and unit queries retain camelCase and number-unit subpart expansion", () => {
  const w = world()
  const src = makePublicSource(w, "cjk-code")
  upsertDocument(w.ctx, src.ds(), {
    docId: "ssr",
    title: "SSR Notes",
    body: "Fix use session hydration timing. 確認手順をまとめた。",
  })
  upsertDocument(w.ctx, src.ds(), {
    docId: "timeout",
    title: "Timeout Notes",
    body: "タイムアウトを 1500 ms に延長した。",
  })

  expect(searchDocuments(w.ctx, [src.id], { q: "useSessionHydrationを確認" }).map((h) => h.docId)).toEqual(["ssr"])
  expect(searchDocuments(w.ctx, [src.id], { q: "1500msのタイムアウト" }).map((h) => h.docId)).toEqual(["timeout"])
})

test("symbol-only terms and phrases inside OR groups preserve OR semantics", () => {
  const w = world()
  const src = makePublicSource(w, "sym-or")
  upsertDocument(w.ctx, src.ds(), {
    docId: "flow",
    title: "Pipeline",
    body: "build -> test",
  })

  expect(searchDocuments(w.ctx, [src.id], { q: 'arrow OR "->"' }).map((h) => h.docId)).toEqual(["flow"])
  expect(searchDocuments(w.ctx, [src.id], { q: '"->" OR "=>"' }).map((h) => h.docId)).toEqual(["flow"])
})

test("status reports backfilling instead of stale degraded error while retrying a local model download", async () => {
  vi.useFakeTimers()
  const w = world()
  w.ctx.config.data_source_search.embedding.auto_download = true
  w.ctx.config.workspaces.min_free_disk_mb = 0

  let attempts = 0
  let releaseSecond!: () => void
  const secondHold = new Promise<void>((resolve) => {
    releaseSecond = resolve
  })
  const agent = new MockAgent()
  agent.disableNetConnect()
  agent
    .get("https://huggingface.co")
    .intercept({ path: /^\/onnx-community\/embeddinggemma-300m-ONNX\/resolve\//, method: "GET" })
    .reply(async () => {
      attempts++
      if (attempts === 1) return { statusCode: 503, data: "unavailable" }
      await secondHold
      return { statusCode: 503, data: "unavailable" }
    })
    .persist()
  w.ctx.runtime.dispatchers.set("none", agent as unknown as NonNullable<ReturnType<typeof w.ctx.runtime.dispatchers.get>>)

  const src = makePublicSource(w, "dl-retry-status")
  upsertDocument(w.ctx, src.ds(), { docId: "d1", body: "needs local embedding download" })

  try {
    w.ctx.embeddings.start()
    await vi.advanceTimersByTimeAsync(100)
    expect(attempts).toBe(1)
    expect(w.ctx.embeddings.status().state).toBe("degraded")

    await vi.advanceTimersByTimeAsync(30_000)
    expect(attempts).toBe(2)

    const duringRetry = w.ctx.embeddings.status()
    expect(duringRetry.state).toBe("backfilling")
    expect(duringRetry.reason).toBe("Downloading local embedding model.")
  } finally {
    releaseSecond()
    await w.ctx.embeddings.stop()
    await agent.close()
  }
})

test("standalone unquoted punctuation alongside words does not break strict lexical matching or strong-signal bypass", async () => {
  const w = world()
  const src = makePublicSource(w, "punct")
  upsertDocument(w.ctx, src.ds(), { docId: "deploy-guide", title: "Deploy guide", body: "Steps to deploy safely to production" })
  upsertDocument(w.ctx, src.ds(), { docId: "plan-exec", title: "Workflow", body: "How Plan mode transitions to Execution mode" })
  upsertDocument(w.ctx, src.ds(), { docId: "ja-auth", title: "認証手順", body: "ログインと認証の手順をまとめた資料" })
  setDocVec(w, src.id, "deploy-guide", unitVec({ 0: 1 }))
  setDocVec(w, src.id, "plan-exec", unitVec({ 0: 1 }))
  setDocVec(w, src.id, "ja-auth", unitVec({ 0: 1 }))

  let embedCalls = 0
  w.ctx.embed = async () => {
    embedCalls++
    return { vectors: [unitVec({ 0: 1 })] }
  }
  const session = addSession(w.ctx, w.teamWs, { actor: w.alice })

  expect(searchDocuments(w.ctx, [src.id], { q: "deploy ?" }).map((h) => h.docId)).toEqual(["deploy-guide"])

  const singlePunct = JSON.parse((await dataSourceSearch(w.ctx, session, { q: "deploy ?" })).text) as {
    hits: { doc_id: string }[]
    match_mode: string
  }
  expect(singlePunct.hits.map((h) => h.doc_id)).toEqual(["deploy-guide"])
  expect(singlePunct.match_mode).toBe("strict")

  const dashSep = JSON.parse((await dataSourceSearch(w.ctx, session, { q: "Plan - Execution" })).text) as {
    hits: { doc_id: string }[]
    match_mode: string
    unmatched_terms: string[]
  }
  expect(dashSep.hits.map((h) => h.doc_id)).toEqual(["plan-exec"])
  expect(dashSep.match_mode).toBe("strict")
  expect(dashSep.unmatched_terms).toEqual([])

  const jaSlash = JSON.parse((await dataSourceSearch(w.ctx, session, { q: "ログイン / 認証" })).text) as {
    hits: { doc_id: string }[]
    match_mode: string
    unmatched_terms: string[]
  }
  expect(jaSlash.hits.map((h) => h.doc_id)).toEqual(["ja-auth"])
  expect(jaSlash.match_mode).toBe("strict")
  expect(jaSlash.unmatched_terms).toEqual([])
  expect(embedCalls).toBe(0)
})

test("setPaused(true) aborts in-flight API backfill and query embedding requests with zero post-pause spend or chunk poisoning", async () => {
  const w = world()
  let backfillAborted = false
  let queryAborted = false
  let backfillArrived!: () => void
  const backfillReady = new Promise<void>((r) => {
    backfillArrived = r
  })
  let queryArrived!: () => void
  const queryReady = new Promise<void>((r) => {
    queryArrived = r
  })
  let releaseAll!: () => void
  const hold = new Promise<void>((r) => {
    releaseAll = r
  })

  let reqIdx = 0
  const srv = createServer((req, res) => {
    const idx = ++reqIdx
    let raw = ""
    req.on("data", (c) => (raw += c))
    req.on("end", () => {
      const parsed = JSON.parse(raw || "{}") as { input: string[] }
      const isQuery = idx === 2
      if (isQuery) queryArrived()
      else backfillArrived()
      res.on("close", () => {
        if (!res.writableEnded) {
          if (isQuery) queryAborted = true
          else backfillAborted = true
        }
      })
      void hold.then(() => {
        if (!res.destroyed) {
          res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              data: parsed.input.map((_, index) => ({ index, embedding: Array.from({ length: 64 }, (_v, i) => (i === 0 ? 1 : 0)) })),
              usage: { total_tokens: 100 },
            }),
          )
        }
      })
    })
  })
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r))
  servers.push(srv)
  const { port } = srv.address() as AddressInfo

  w.ctx.runtime.egressOverrides = { route: () => ({ host: "127.0.0.1", port }) }
  w.ctx.config.data_source_search.embedding = {
    mode: "api",
    provider: "custom-emb",
    endpoint: "http://151.101.1.1/v1/embeddings",
    model: "text-embedding-3-small",
    dimensions: 64,
    min_cosine: null,
    idle_unload_min: 15,
    auto_download: false,
  }
  setProvider(w.ctx, "embedding:custom-emb", { apiKey: "embed-key" })

  const src = makePublicSource(w, "pause-inflight")
  upsertDocument(w.ctx, src.ds(), { docId: "d1", body: "document waiting for api backfill" })
  upsertDocument(w.ctx, src.ds(), { docId: "ready-doc", body: "ready document so query attempts embedding" })
  setDocVec(w, src.id, "ready-doc", new Float32Array(64).fill(1 / 8), w.ctx.embeddings.modelKey()!)
  const session = addSession(w.ctx, w.teamWs, { actor: w.alice })

  const drain = w.ctx.embeddings.drainNow()
  await backfillReady
  const searchPromise = dataSourceSearch(w.ctx, session, { q: "unmatched_semantic_concept" })
  await queryReady

  setPaused(w.ctx, "operator", true)
  await new Promise<void>((r) => setTimeout(r, 80))
  releaseAll()
  await drain
  const searchRes = JSON.parse((await searchPromise).text) as { hits: unknown[]; match_mode: string }

  expect(backfillAborted).toBe(true)
  expect(queryAborted).toBe(true)
  expect(searchRes.hits).toEqual([])
  expect(searchRes.match_mode).toBe("none")
  const chunk = w.ctx.db.get<{ has_vec: number; embed_attempts: number; embed_error: string | null }>(
    "SELECT CASE WHEN embedding IS NOT NULL THEN 1 ELSE 0 END AS has_vec, embed_attempts, embed_error FROM data_source_chunks WHERE doc_rowid = (SELECT id FROM data_source_documents WHERE data_source_id = ? AND doc_id = 'd1')",
    src.id,
  )!
  expect(chunk).toEqual({ has_vec: 0, embed_attempts: 0, embed_error: null })
  const usage = w.ctx.db.get<{ tokens: number }>("SELECT COALESCE(SUM(tokens), 0) AS tokens FROM usage_daily")!
  expect(usage.tokens).toBe(0)
})

test("OR clause combining a generic word with an unquoted symbol is not dropped as boilerplate in Tier 3 relaxed search", async () => {
  const w = world()
  const src = makePublicSource(w, "generic-sym")
  upsertDocument(w.ctx, src.ds(), { docId: "flow", title: "Pipeline", body: "build -> test" })

  const relaxedHits = searchDocuments(w.ctx, [src.id], { q: "error OR -> nonexistent_term" })
  expect(relaxedHits.map((h) => h.docId)).toEqual(["flow"])

  setDocVec(w, src.id, "flow", unitVec({ 0: 1 }))
  let embedCalls = 0
  w.ctx.embed = async () => {
    embedCalls++
    return { vectors: [unitVec({ 0: 1 })] }
  }
  const session = addSession(w.ctx, w.teamWs, { actor: w.alice })
  const strictRes = JSON.parse((await dataSourceSearch(w.ctx, session, { q: "error OR ->" })).text) as {
    hits: { doc_id: string }[]
    match_mode: string
  }
  expect(strictRes.hits.map((h) => h.doc_id)).toEqual(["flow"])
  expect(strictRes.match_mode).toBe("strict")
  expect(embedCalls).toBe(0)
})

test("Tier 3 relaxed search filters boilerplate and High-DF per matched branch rather than across the whole OR clause", async () => {
  const w = world()
  w.ctx.config.data_source_search.embedding.mode = "off"
  const { id: privId } = createDataSource(w.ctx, w.root, {
    kind: "push",
    name: "hr-private",
    integrationId: null,
    confidentiality: "PRIVATE",
    integrity: "CLEAN",
    sourceConfig: "{}",
    acl: [{ kind: "group", id: w.team }],
  })
  setResourceEnabled(w.ctx, w.alice, w.teamWs, "data_source", privId, true)
  const privDs = () => getDataSource(w.ctx, privId)!
  upsertDocument(w.ctx, privDs(), {
    docId: "hr-1",
    title: "Attendance policy",
    body: "Status: active\nMode: hybrid\nReport any error to HR.",
  })

  const session = addSession(w.ctx, w.teamWs, { actor: w.alice })
  const genericOnly = JSON.parse((await dataSourceSearch(w.ctx, session, { q: "error OR frobnicate nonexistent_xyz" })).text) as {
    hits: { doc_id: string }[]
    match_mode: string
  }
  expect(genericOnly.hits).toEqual([])
  expect(genericOnly.match_mode).toBe("none")

  const src = makePublicSource(w, "high-df-or")
  for (let i = 0; i < 25; i++) {
    upsertDocument(w.ctx, src.ds(), { docId: `common-${i}`, title: `Log ${i}`, body: `routine deploy error log entry ${i}` })
  }
  upsertDocument(w.ctx, src.ds(), { docId: "rare-word", title: "Special note", body: "frobnicate calibration guide" })
  upsertDocument(w.ctx, src.ds(), { docId: "rare-symbol", title: "Pipeline", body: "build -> test -> release" })

  expect(searchDocuments(w.ctx, [src.id], { q: "deploy OR frobnicate nonexistent_xyz" }).map((h) => h.docId)).toEqual(["rare-word"])
  expect(searchDocuments(w.ctx, [src.id], { q: "error OR -> nonexistent_xyz" }).map((h) => h.docId)).toEqual(["rare-symbol"])

  const phraseSrc = makePublicSource(w, "high-df-phrase")
  for (let i = 0; i < 25; i++) {
    upsertDocument(w.ctx, phraseSrc.ds(), { docId: `split-${i}`, title: `Note ${i}`, body: `public api handbook entry ${i} with zero error observed` })
  }
  upsertDocument(w.ctx, phraseSrc.ds(), { docId: "exact-phrase", title: "Incident", body: "upstream gateway returned api error 502" })
  expect(searchDocuments(w.ctx, [phraseSrc.id], { q: '"api error" nonexistent_xyz' }).map((h) => h.docId)).toEqual(["exact-phrase"])
})

test("embedQuery after stop returns null without issuing API requests, billing usage, or starting downloads", async () => {
  const w = world()
  let apiHits = 0
  const srv = createServer((req, res) => {
    apiHits++
    let raw = ""
    req.on("data", (c) => (raw += c))
    req.on("end", () => {
      const parsed = JSON.parse(raw || "{}") as { input: string[] }
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          data: parsed.input.map((_, index) => ({ index, embedding: Array.from({ length: 64 }, (_v, i) => (i === 0 ? 1 : 0)) })),
          usage: { total_tokens: 50 },
        }),
      )
    })
  })
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r))
  servers.push(srv)
  const { port } = srv.address() as AddressInfo

  w.ctx.runtime.egressOverrides = { route: () => ({ host: "127.0.0.1", port }) }
  w.ctx.config.data_source_search.embedding = {
    mode: "api",
    provider: "custom-emb",
    endpoint: "http://151.101.1.1/v1/embeddings",
    model: "text-embedding-3-small",
    dimensions: 64,
    min_cosine: null,
    idle_unload_min: 15,
    auto_download: false,
  }
  setProvider(w.ctx, "embedding:custom-emb", { apiKey: "embed-key" })
  const sessionId = addSession(w.ctx, w.teamWs, { actor: w.alice })
  const session = w.ctx.db.get<{ id: string; workspace_id: string; usage_usd: number; budget_usd: number }>(
    "SELECT id, workspace_id, usage_usd, budget_usd FROM sessions WHERE id = ?",
    sessionId,
  )!

  await w.ctx.embeddings.stop()
  expect(await w.ctx.embeddings.embedQuery("late query after stop", { session })).toBeNull()
  expect(apiHits).toBe(0)

  const wLocal = world()
  wLocal.ctx.config.data_source_search.embedding.auto_download = true
  wLocal.ctx.config.workspaces.min_free_disk_mb = 0
  let dlHits = 0
  const agent = new MockAgent()
  agent.disableNetConnect()
  agent
    .get("https://huggingface.co")
    .intercept({ path: /^\/onnx-community\/embeddinggemma-300m-ONNX\/resolve\//, method: "GET" })
    .reply(() => {
      dlHits++
      return { statusCode: 503, data: "unavailable" }
    })
    .persist()
  wLocal.ctx.runtime.dispatchers.set("none", agent as unknown as NonNullable<ReturnType<typeof wLocal.ctx.runtime.dispatchers.get>>)
  const localSessionId = addSession(wLocal.ctx, wLocal.teamWs, { actor: wLocal.alice })
  const localSession = wLocal.ctx.db.get<{ id: string; workspace_id: string; usage_usd: number; budget_usd: number }>(
    "SELECT id, workspace_id, usage_usd, budget_usd FROM sessions WHERE id = ?",
    localSessionId,
  )!

  try {
    await wLocal.ctx.embeddings.stop()
    expect(await wLocal.ctx.embeddings.embedQuery("late local query after stop", { session: localSession })).toBeNull()
    await new Promise<void>((r) => setTimeout(r, 30))
    expect(dlHits).toBe(0)
  } finally {
    await agent.close()
  }
})

test("blank quoted phrase alongside exclusion is rejected and non-numeric embedding vector elements throw", () => {
  expect(() => parseSearchQuery('"   " -staging')).toThrow(/at least one search word/i)
  expect(() => validateAndNormalizeVector([1, null as unknown as number, 0, 0], 4)).toThrow(/non-finite/i)
})

test("concurrent async tokenization of large CJK documents and query parsing preserves all tokens without regex state corruption", async () => {
  const w = world()
  w.ctx.config.data_source_search.embedding.mode = "off"
  const src = makePublicSource(w, "concurrent-cjk")

  const docABody = `${"あ".repeat(2000)} canarytail alpha beta ${"a".repeat(65_000)}`
  const docBBody = `${"b".repeat(80_000)} ${"い".repeat(2000)} docbtail gamma delta`

  await Promise.all([
    upsertDocumentAsync(w.ctx, src.ds(), { docId: "doc-a", title: "Doc A", body: docABody }),
    upsertDocumentAsync(w.ctx, src.ds(), { docId: "doc-b", title: "Doc B", body: docBBody }),
  ])

  expect(searchDocuments(w.ctx, [src.id], { q: "canarytail alpha beta" }).map((h) => h.docId)).toEqual(["doc-a"])
  expect(searchDocuments(w.ctx, [src.id], { q: "docbtail gamma delta" }).map((h) => h.docId)).toEqual(["doc-b"])

  const body = `${"日本語テスト".repeat(400)} UNIQUE_MARKER_R6 ${"x".repeat(65_000)}`
  const expected = tokenizeForIndex(body)
  const pending = tokenizeForIndexAsync(body)
  parseSearchQuery("検索テスト")
  expect(await pending).toBe(expected)
})

test("tokenizeForIndexAsync yields to the event loop on large multi-line Japanese documents", async () => {
  const body = "本番環境のデプロイ手順とデータベース設定の確認記録。\n".repeat(2600)
  let yieldedBeforeDone = false
  let done = false
  setImmediate(() => {
    if (!done) yieldedBeforeDone = true
  })

  const tokens = await tokenizeForIndexAsync(body)
  done = true

  expect(tokens.length).toBeGreaterThan(0)
  expect(yieldedBeforeDone).toBe(true)
})

function configureCustomApi(w: ReturnType<typeof world>, port: number) {
  w.ctx.runtime.egressOverrides = { route: () => ({ host: "127.0.0.1", port }) }
  w.ctx.config.data_source_search.embedding = {
    mode: "api",
    provider: "custom-emb",
    endpoint: "http://151.101.1.1/v1/embeddings",
    model: "text-embedding-3-small",
    dimensions: 64,
    min_cosine: null,
    idle_unload_min: 15,
    auto_download: false,
  }
  setProvider(w.ctx, "embedding:custom-emb", { apiKey: "embed-key" })
}

test("stop during API bisection prevents right-half HTTP requests and prevents in-flight backfill commits", async () => {
  const w = world()
  const batches: string[][] = []
  let leftArrived!: () => void
  const leftReady = new Promise<void>((resolve) => {
    leftArrived = resolve
  })
  let releaseLeft!: () => void
  const leftHold = new Promise<void>((resolve) => {
    releaseLeft = resolve
  })

  const srv = createServer((req, res) => {
    let raw = ""
    req.on("data", (c) => (raw += c))
    req.on("end", () => {
      const parsed = JSON.parse(raw || "{}") as { input: string[] }
      batches.push(parsed.input)
      if (parsed.input.length > 1) {
        res.writeHead(400, { "content-type": "application/json" }).end('{"error":"bad batch"}')
        return
      }
      if (batches.length === 2) {
        leftArrived()
        void leftHold.then(() => {
          if (!res.destroyed) res.writeHead(500, { "content-type": "application/json" }).end("{}")
        })
        return
      }
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          data: parsed.input.map((_, index) => ({ index, embedding: Array.from({ length: 64 }, (_v, i) => (i === 0 ? 1 : 0)) })),
          usage: { total_tokens: 10 },
        }),
      )
    })
  })
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r))
  servers.push(srv)
  configureCustomApi(w, (srv.address() as AddressInfo).port)

  const src = makePublicSource(w, "bisect-stop")
  upsertDocument(w.ctx, src.ds(), { docId: "d1", body: "first chunk text" })
  upsertDocument(w.ctx, src.ds(), { docId: "d2", body: "second chunk text" })

  const drain = w.ctx.embeddings.drainNow()
  await leftReady
  await w.ctx.embeddings.stop()
  releaseLeft()
  await drain
  expect(batches.length).toBe(2)

  const wCommit = world()
  wCommit.ctx.config.data_source_search.embedding = {
    mode: "api",
    provider: "openai",
    endpoint: null,
    model: "text-embedding-3-small",
    dimensions: 64,
    min_cosine: null,
    idle_unload_min: 15,
    auto_download: false,
  }
  setProvider(wCommit.ctx, "embedding:openai", { apiKey: "embed-key" })
  let started!: () => void
  const startedPromise = new Promise<void>((r) => {
    started = r
  })
  let release!: () => void
  const hold = new Promise<void>((r) => {
    release = r
  })
  wCommit.ctx.embed = async ({ texts }) => {
    started()
    await hold
    return { vectors: texts.map(() => new Float32Array(64).fill(1 / 8)), tokens: 42, usd: 0.001 }
  }
  const src2 = makePublicSource(wCommit, "stop-commit")
  upsertDocument(wCommit.ctx, src2.ds(), { docId: "d1", body: "in-flight chunk before shutdown" })
  const drain2 = wCommit.ctx.embeddings.drainNow()
  await startedPromise
  await wCommit.ctx.embeddings.stop()
  release()
  await drain2
  expect(wCommit.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM data_source_chunks WHERE embedding IS NOT NULL")!.n).toBe(0)
  expect(wCommit.ctx.db.get<{ n: number }>("SELECT COALESCE(SUM(tokens), 0) AS n FROM usage_daily")!.n).toBe(0)
})

test("API bisection stops immediately on HTTP 429 Retry-After without sending the right half or overwriting degraded reason", async () => {
  const w = world()
  const calls: number[] = []
  const srv = createServer((req, res) => {
    let raw = ""
    req.on("data", (c) => (raw += c))
    req.on("end", () => {
      const parsed = JSON.parse(raw || "{}") as { input: string[] }
      calls.push(parsed.input.length)
      if (parsed.input.length > 1) {
        res.writeHead(400, { "content-type": "application/json" }).end('{"error":"bad batch"}')
        return
      }
      res.writeHead(429, { "content-type": "application/json", "retry-after": "60" }).end('{"error":"rate limited"}')
    })
  })
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r))
  servers.push(srv)
  configureCustomApi(w, (srv.address() as AddressInfo).port)

  const src = makePublicSource(w, "bisect-429")
  upsertDocument(w.ctx, src.ds(), { docId: "d1", body: "chunk alpha" })
  upsertDocument(w.ctx, src.ds(), { docId: "d2", body: "chunk beta" })

  await w.ctx.embeddings.drainNow()

  expect(calls).toEqual([2, 1])
  expect(w.ctx.embeddings.status().reason).toMatch(/429|rate-limiting/i)
})

test("parseApiResponse rejects top-level JSON null with a clean invalid-JSON message instead of a raw TypeError", async () => {
  const w = world()
  const srv = createServer((req, res) => {
    req.resume()
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" }).end("null")
    })
  })
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r))
  servers.push(srv)
  configureCustomApi(w, (srv.address() as AddressInfo).port)

  const src = makePublicSource(w, "null-json")
  upsertDocument(w.ctx, src.ds(), { docId: "d1", body: "chunk expecting clean error" })

  await w.ctx.embeddings.drainNow()

  const chunk = w.ctx.db.get<{ embed_error: string | null }>("SELECT embed_error FROM data_source_chunks WHERE data_source_id = ?", src.id)!
  expect(chunk.embed_error).toBe("Embedding provider returned invalid JSON.")
})

test("enqueueReindex(embeddings) during API bisection short-circuits right half instead of making wasted paid API calls", async () => {
  const w = world()
  const batchSizes: number[] = []
  let leftArrived!: () => void
  const leftReady = new Promise<void>((r) => {
    leftArrived = r
  })
  let releaseLeft!: () => void
  const leftHold = new Promise<void>((r) => {
    releaseLeft = r
  })

  const srv = createServer((req, res) => {
    let raw = ""
    req.on("data", (c) => (raw += c))
    req.on("end", () => {
      const parsed = JSON.parse(raw || "{}") as { input: string[] }
      const callNum = batchSizes.push(parsed.input.length)
      if (callNum === 1) {
        res.writeHead(400, { "content-type": "application/json" }).end('{"error":"bad batch"}')
        return
      }
      if (callNum === 2) {
        leftArrived()
        void leftHold.then(() => {
          if (!res.destroyed) {
            res.writeHead(200, { "content-type": "application/json" }).end(
              JSON.stringify({
                data: parsed.input.map((_, index) => ({ index, embedding: Array.from({ length: 64 }, (_v, i) => (i === 0 ? 1 : 0)) })),
                usage: { total_tokens: 10 },
              }),
            )
          }
        })
        return
      }
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          data: parsed.input.map((_, index) => ({ index, embedding: Array.from({ length: 64 }, (_v, i) => (i === 0 ? 1 : 0)) })),
          usage: { total_tokens: 10 },
        }),
      )
    })
  })
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r))
  servers.push(srv)
  configureCustomApi(w, (srv.address() as AddressInfo).port)

  const src = makePublicSource(w, "bisect-reindex")
  upsertDocument(w.ctx, src.ds(), { docId: "d1", body: "first bisect chunk" })
  upsertDocument(w.ctx, src.ds(), { docId: "d2", body: "second bisect chunk" })

  const drain = w.ctx.embeddings.drainNow()
  await leftReady
  w.ctx.embeddings.enqueueReindex({ mode: "embeddings" })
  releaseLeft()
  await drain

  expect(batchSizes).toEqual([2, 1, 2])
})

test("API bisection stops before sending the right half when the left half reaches limits.global_daily_usd", async () => {
  const w = world()
  const batchSizes: number[] = []
  const srv = createServer((req, res) => {
    let raw = ""
    req.on("data", (c) => (raw += c))
    req.on("end", () => {
      const parsed = JSON.parse(raw || "{}") as { input: string[] }
      const callNum = batchSizes.push(parsed.input.length)
      if (callNum === 1) {
        res.writeHead(413, { "content-type": "application/json" }).end('{"error":"too large"}')
        return
      }
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          data: parsed.input.map((_, index) => ({ index, embedding: Array.from({ length: 64 }, (_v, i) => (i === 0 ? 1 : 0)) })),
          usage: { total_tokens: 100_000 },
        }),
      )
    })
  })
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r))
  servers.push(srv)
  configureCustomApi(w, (srv.address() as AddressInfo).port)
  w.ctx.config.limits.global_daily_usd = 0.001

  const src = makePublicSource(w, "bisect-budget")
  upsertDocument(w.ctx, src.ds(), { docId: "d1", body: "left half chunk" })
  upsertDocument(w.ctx, src.ds(), { docId: "d2", body: "right half chunk" })

  await w.ctx.embeddings.drainNow()

  expect(batchSizes).toEqual([2, 1])
  expect(w.ctx.embeddings.status().embeddedChunks).toBe(1)
  expect(w.ctx.embeddings.status().pendingChunks).toBe(1)
})

test("below-cutoff Tier 3 hit with a remaining dimension-mismatched chunk is retained when >500 mismatched chunks exist", async () => {
  const w = world()
  w.ctx.config.data_source_search.embedding = {
    mode: "api",
    provider: "custom-emb",
    endpoint: "http://151.101.1.1/v1/embeddings",
    model: "bge-test",
    dimensions: null,
    min_cosine: null,
    idle_unload_min: 15,
    auto_download: false,
  }
  const modelKey = w.ctx.embeddings.modelKey()!
  const src = makePublicSource(w, "dim-mismatch")

  const makeDimVec = (dims: number, idx: number) => {
    const v = new Float32Array(dims)
    v[idx] = 1
    return v
  }
  const oldBlob = vectorToBlob(makeDimVec(64, 0))
  const newOrthoBlob = vectorToBlob(makeDimVec(128, 1))
  const newMatchBlob = vectorToBlob(makeDimVec(128, 0))

  w.ctx.db.tx(() => {
    for (let i = 0; i < 501; i++) {
      const doc = w.ctx.db.get<{ id: number }>(
        `INSERT INTO data_source_documents (data_source_id, doc_id, title, author, ts, integrity, body, metadata, updated, search_hash, chunks_dirty)
         VALUES (?, ?, '', '', '2026-01-01T00:00:00.000Z', 'CLEAN', 'filler', '{}', '2026-01-01T00:00:00.000Z', 'v1:0', 0) RETURNING id`,
        src.id,
        `filler-${i}`,
      )!
      w.ctx.db.run(
        `INSERT INTO data_source_chunks (doc_rowid, data_source_id, chunk_index, char_start, char_end, line_start, line_end, content_sha256, embedding, embedding_model, embed_attempts, retry_after, embed_error)
         VALUES (?, ?, 0, 0, 6, 1, 1, ?, ?, ?, 0, NULL, NULL)`,
        doc.id,
        src.id,
        String(i).padStart(64, "a"),
        oldBlob,
        modelKey,
      )
    }
  })

  const part1 = `${"alpha filler sentence. ".repeat(30)}\n\n`
  const part2 = `rare_target_term appears in chunk two ${"beta filler sentence. ".repeat(30)}`
  upsertDocument(w.ctx, src.ds(), {
    docId: "partial-mismatch",
    title: "Partially migrated doc",
    ts: "2026-06-01T00:00:00.000Z",
    body: part1 + part2,
  })
  const targetDoc = w.ctx.db.get<{ id: number }>("SELECT id FROM data_source_documents WHERE data_source_id = ? AND doc_id = 'partial-mismatch'", src.id)!
  const targetChunks = w.ctx.db.all<{ id: number; chunk_index: number }>(
    "SELECT id, chunk_index FROM data_source_chunks WHERE doc_rowid = ? ORDER BY chunk_index",
    targetDoc.id,
  )
  expect(targetChunks.length).toBe(2)
  w.ctx.db.run("UPDATE data_source_chunks SET embedding = ?, embedding_model = ? WHERE id = ?", newOrthoBlob, modelKey, targetChunks[0]!.id)
  w.ctx.db.run("UPDATE data_source_chunks SET embedding = ?, embedding_model = ? WHERE id = ?", oldBlob, modelKey, targetChunks[1]!.id)

  upsertDocument(w.ctx, src.ds(), {
    docId: "sem-winner",
    title: "Semantic hit",
    ts: "2026-06-02T00:00:00.000Z",
    body: "completely different words",
  })
  const winnerDoc = w.ctx.db.get<{ id: number }>("SELECT id FROM data_source_documents WHERE data_source_id = ? AND doc_id = 'sem-winner'", src.id)!
  w.ctx.db.run("UPDATE data_source_chunks SET embedding = ?, embedding_model = ? WHERE doc_rowid = ?", newMatchBlob, modelKey, winnerDoc.id)

  w.ctx.embed = async () => ({ vectors: [makeDimVec(128, 0)] })
  const session = addSession(w.ctx, w.teamWs, { actor: w.alice })

  const res = JSON.parse((await dataSourceSearch(w.ctx, session, { q: "rare_target_term unmatched_second_word" })).text) as {
    hits: { doc_id: string }[]
    match_mode: string
  }
  expect(res.hits.map((h) => h.doc_id)).toEqual(["sem-winner", "partial-mismatch"])
  expect(res.match_mode).toBe("hybrid")
})

test("stopword-only OR queries preserve OR semantics and timestamps rolling outside 4-digit UTC years are rejected", () => {
  const parsed = parseSearchQuery("in OR on")
  expect(parsed.clauses.length).toBe(1)
  expect(parsed.clauses[0]!.branches.length).toBe(2)
  expect(normalizeDocTs("9999-12-31T23:30:00-02:00", "lenient")).toBe("")
  expect(() => normalizeDocTs("0000-01-01T00:30:00+02:00", "strict")).toThrow(/date and time/i)
})
