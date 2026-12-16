import { existsSync, mkdirSync, symlinkSync } from "node:fs"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { dirname, join, resolve } from "node:path"
import { afterEach, expect, test } from "vitest"

import { createCliApp } from "../src/daemon/cli-server.ts"
import { dataSourceSearch } from "../src/daemon/core/broker.ts"
import { createDataSource, getDataSource, upsertDocument } from "../src/daemon/core/data-sources.ts"
import { setPaused } from "../src/daemon/core/egress.ts"
import { setResourceEnabled } from "../src/daemon/core/resources.ts"
import { setProvider } from "../src/daemon/llm/index.ts"
import type { DataSourceSearchStatus } from "../src/shared/model.ts"
import { client } from "./client.ts"
import { addSession, world } from "./helpers.ts"

const servers: ReturnType<typeof createServer>[] = []
afterEach(() => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections()
    s.close()
  }
})

async function startEmbedServer(
  handler: (body: { input: string[]; model?: string; dimensions?: number }, auth: string | undefined) => { status: number; body: unknown },
) {
  const srv = createServer((req, res) => {
    let raw = ""
    req.on("data", (chunk) => (raw += chunk))
    req.on("end", () => {
      const parsed = JSON.parse(raw || "{}") as { input: string[]; model?: string; dimensions?: number }
      const out = handler(parsed, req.headers.authorization)
      res.writeHead(out.status, { "content-type": "application/json" }).end(JSON.stringify(out.body))
    })
  })
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r))
  servers.push(srv)
  const { port } = srv.address() as AddressInfo
  return { port }
}

function makePush(w: ReturnType<typeof world>, name: string, conf: "PUBLIC" | "PRIVATE" = "PUBLIC") {
  const { id } = createDataSource(w.ctx, w.root, {
    kind: "push",
    name,
    integrationId: null,
    confidentiality: conf,
    integrity: "CLEAN",
    sourceConfig: "{}",
    acl: conf === "PUBLIC" ? [] : [{ kind: "group", id: w.team }],
  })
  setResourceEnabled(w.ctx, w.alice, w.teamWs, "data_source", id, true)
  return { id, ds: () => getDataSource(w.ctx, id)! }
}

test("background worker drains lexical backfill, chunking, and embedding with exact-hash CAS and retries", async () => {
  const w = world()
  const src = makePush(w, "docs")
  upsertDocument(w.ctx, src.ds(), { docId: "d1", title: "Alpha", ts: "2026-03-01T10:00:00Z", body: "Content for embedding" })

  // Simulate pre-migration row needing lexical backfill + chunking
  w.ctx.db.run("UPDATE data_source_documents SET search_hash = NULL, chunks_dirty = 1, ts = '2026-03-01T19:00:00+09:00' WHERE data_source_id = ?", src.id)
  w.ctx.db.run("DELETE FROM data_source_chunks WHERE data_source_id = ?", src.id)

  w.ctx.embed = async ({ texts }) => ({
    vectors: texts.map(() => new Float32Array(768).fill(1)),
  })

  await w.ctx.embeddings.drainNow()

  const doc = w.ctx.db.get<{ search_hash: string | null; chunks_dirty: number; ts: string }>(
    "SELECT search_hash, chunks_dirty, ts FROM data_source_documents WHERE data_source_id = ? AND doc_id = 'd1'",
    src.id,
  )!
  expect(doc.search_hash).toMatch(/^v1:/)
  expect(doc.chunks_dirty).toBe(0)
  expect(doc.ts).toBe("2026-03-01T10:00:00.000Z")

  const chunk = w.ctx.db.get<{ embedding: Buffer | null; embedding_model: string | null; embed_attempts: number }>(
    "SELECT embedding, embedding_model, embed_attempts FROM data_source_chunks WHERE data_source_id = ?",
    src.id,
  )!
  expect(chunk.embedding).not.toBeNull()
  expect(chunk.embedding!.byteLength).toBe(768 * 4)
  expect(chunk.embedding_model).toBe("local:embeddinggemma-300m@768")
  expect(chunk.embed_attempts).toBe(0)
})

test("api mode custom endpoint enforces strict embedding:<provider> isolation, env-gate non-poisoning, and 400 bisection", async () => {
  const w = world()
  const receivedAuths: (string | undefined)[] = []
  const srv = await startEmbedServer((body, auth) => {
    receivedAuths.push(auth)
    if (body.input.some((t) => t.includes("BAD_CHUNK"))) {
      return { status: 400, body: { error: { message: "bad input token" } } }
    }
    return {
      status: 200,
      body: {
        data: body.input.map((_, index) => ({ index, embedding: Array.from({ length: 64 }, (_v, i) => (i === 0 ? 3 : 0)) })),
        usage: { total_tokens: body.input.length * 10 },
      },
    }
  })

  w.ctx.runtime.egressOverrides = { route: () => ({ host: "127.0.0.1", port: srv.port }) }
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

  const src = makePush(w, "api-docs")
  upsertDocument(w.ctx, src.ds(), { docId: "good", title: "Good", body: "Healthy chunk content" })
  upsertDocument(w.ctx, src.ds(), { docId: "bad", title: "Bad", body: "Contains BAD_CHUNK payload" })

  // Storing LLM provider 'custom-emb' (without 'embedding:' prefix) MUST NOT satisfy custom endpoint auth!
  setProvider(w.ctx, "custom-emb", { api: "openai_chat", apiKey: "wrong-llm-key" })
  await w.ctx.embeddings.drainNow()
  expect(receivedAuths).toEqual([])
  expect(w.ctx.embeddings.status().state).toBe("degraded")
  expect(w.ctx.db.all<{ embed_attempts: number }>("SELECT embed_attempts FROM data_source_chunks WHERE data_source_id = ?", src.id)).toEqual([
    { embed_attempts: 0 },
    { embed_attempts: 0 },
  ])

  // Storing 'embedding:custom-emb' unlocks auth; PAUSED still blocks without poisoning chunks
  setProvider(w.ctx, "embedding:custom-emb", { apiKey: "embed-only-secret" })
  setPaused(w.ctx, "operator", true)
  await w.ctx.embeddings.drainNow()
  expect(receivedAuths).toEqual([])
  expect(w.ctx.db.all<{ embed_attempts: number }>("SELECT embed_attempts FROM data_source_chunks WHERE data_source_id = ?", src.id)).toEqual([
    { embed_attempts: 0 },
    { embed_attempts: 0 },
  ])

  // Unpause: batch hits 400 -> bisects -> 'good' succeeds (L2-normalized!), 'bad' is terminally failed (embed_attempts = 5)
  setPaused(w.ctx, "operator", false)
  await w.ctx.embeddings.drainNow()
  expect(receivedAuths.every((a) => a === "Bearer embed-only-secret")).toBe(true)

  const rows = w.ctx.db.all<{ doc_id: string; has_vec: number; embed_attempts: number; embed_error: string | null }>(
    `SELECT d.doc_id, CASE WHEN c.embedding IS NOT NULL THEN 1 ELSE 0 END AS has_vec, c.embed_attempts, c.embed_error
     FROM data_source_chunks c JOIN data_source_documents d ON d.id = c.doc_rowid
     WHERE c.data_source_id = ? ORDER BY d.doc_id`,
    src.id,
  )
  expect(rows).toEqual([
    { doc_id: "bad", has_vec: 0, embed_attempts: 5, embed_error: expect.stringContaining("400") },
    { doc_id: "good", has_vec: 1, embed_attempts: 0, embed_error: null },
  ])
  expect(w.ctx.embeddings.status().externalApiTarget).toBe("151.101.1.1")
})

test("admin HTTP API and CLI server expose status, enforce roles and mode checks, and execute purge_embeddings atomically", async () => {
  const w = world()
  const src = makePush(w, "admin-src")
  upsertDocument(w.ctx, src.ds(), { docId: "d1", body: "sample document" })
  w.ctx.embed = async ({ texts }) => ({ vectors: texts.map(() => new Float32Array(768).fill(1)) })
  await w.ctx.embeddings.drainNow()

  const admin = client(w.ctx, w.root)
  const member = client(w.ctx, w.alice)

  await expect(member.json("GET", "/api/admin/data-source-search/status")).rejects.toMatchObject({ status: 403 })
  const st = await admin.json<DataSourceSearchStatus>("GET", "/api/admin/data-source-search/status")
  expect(st.mode).toBe("local")
  expect(st.embeddedChunks).toBe(1)

  // purge_embeddings rejected with 409 while mode !== 'off'
  await expect(admin.json("POST", "/api/admin/data-source-search/reindex", { mode: "purge_embeddings" })).rejects.toMatchObject({ status: 409 })
  await expect(admin.json("POST", "/api/admin/data-source-search/reindex", { dataSourceId: "ds_missing", mode: "lexical" })).rejects.toMatchObject({
    status: 404,
  })

  // Switch to 'off': embeddings/retry_failed rejected with 409, purge_embeddings succeeds (202) and removes chunks + marks chunks_dirty = 1
  w.ctx.config.data_source_search.embedding.mode = "off"
  await expect(admin.json("POST", "/api/admin/data-source-search/reindex", { mode: "embeddings" })).rejects.toMatchObject({ status: 409 })
  const res = await admin("POST", "/api/admin/data-source-search/reindex", { mode: "purge_embeddings" })
  expect(res.status).toBe(202)
  await w.ctx.embeddings.drainNow()

  expect(w.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM data_source_chunks")!.n).toBe(0)
  expect(w.ctx.db.get<{ chunks_dirty: number }>("SELECT chunks_dirty FROM data_source_documents WHERE data_source_id = ?", src.id)!.chunks_dirty).toBe(1)

  // CLI server endpoints mirror status & reindex
  const cliApp = createCliApp(w.ctx)
  const cliStatus = await cliApp.request("/data-source/status", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })
  expect(cliStatus.status).toBe(200)
  const cliBody = (await cliStatus.json()) as DataSourceSearchStatus
  expect(cliBody.mode).toBe("off")
  expect(cliBody.embeddedChunks).toBe(0)
})

const CACHED_GEMMA = resolve(import.meta.dirname, "../.tmp/search-bench/hf-cache/onnx-community/embeddinggemma-300m-ONNX")

test.skipIf(!existsSync(CACHED_GEMMA))(
  "real local embeddinggemma-300m ONNX worker finds Japanese paraphrase and cross-lingual hits while preserving BLP isolation",
  async () => {
    const w = world()
    const target = join(w.ctx.paths.embeddingModels, "onnx-community", "embeddinggemma-300m-ONNX")
    mkdirSync(dirname(target), { recursive: true })
    symlinkSync(CACHED_GEMMA, target)

    const eng = makePush(w, "eng-docs", "PUBLIC")
    const hr = makePush(w, "hr-private", "PRIVATE")
    upsertDocument(w.ctx, eng.ds(), {
      docId: "incident-42",
      title: "決済ワーカー障害ポストモーテム",
      body: "決済ワーカーでコネクションプール枯渇が発生し、チェックアウト処理が502タイムアウトを返した。最大接続数を80に増やして復旧。",
    })
    upsertDocument(w.ctx, hr.ds(), {
      docId: "salary-band",
      title: "2026 Compensation Bands",
      body: "Senior engineer salary bands and quarterly executive bonus guidelines.",
    })

    await w.ctx.embeddings.drainNow()
    expect(w.ctx.embeddings.status().embeddedChunks).toBe(2)

    const session = addSession(w.ctx, w.teamWs, { actor: w.alice })
    const crossLingual = await dataSourceSearch(w.ctx, session, { q: "payment checkout connection pool exhaustion" })
    const parsedCross = JSON.parse(crossLingual.text) as { hits: { doc_id: string }[]; match_mode: string }
    expect(parsedCross.hits.map((h) => h.doc_id)).toEqual(["incident-42"])
    expect(parsedCross.match_mode).toBe("semantic")
    expect(crossLingual.public).toBe(true)
    expect(w.ctx.db.all("SELECT source_ref FROM session_accesses WHERE session_id = ?", session)).toEqual([{ source_ref: eng.id }])

    const paraphrase = await dataSourceSearch(w.ctx, session, { q: "クレジットカード課金でDBソケットが不足してエラー" })
    const parsedPara = JSON.parse(paraphrase.text) as { hits: { doc_id: string }[]; match_mode: string }
    expect(parsedPara.hits.map((h) => h.doc_id)).toEqual(["incident-42"])
    expect(parsedPara.match_mode).toBe("semantic")
    expect(w.ctx.db.all("SELECT source_ref FROM session_accesses WHERE session_id = ?", session)).toEqual([{ source_ref: eng.id }])
  },
  60_000,
)
