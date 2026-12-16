import { expect, test } from "vitest"

import { setPaused } from "../src/daemon/core/egress.ts"
import { removeGroupMember } from "../src/daemon/core/groups.ts"
import { upsertWorkspaceLog } from "../src/daemon/core/logs.ts"
import { setResourceEnabled } from "../src/daemon/core/resources.ts"
import { appendEvent, getSession } from "../src/daemon/core/sessions.ts"
import { newId, nowIso } from "../src/daemon/crypto.ts"
import type { UserRow } from "../src/daemon/db/rows.ts"
import { renameSession } from "../src/daemon/engine/actions.ts"
import { client, status } from "./client.ts"
import { addSession, world, type World } from "./helpers.ts"
import { logSourceOf, makeSource, MODEL_KEY, search, setDocVec, unitVec } from "./search-helpers.ts"

const titles = (hits: { title: string }[]) => hits.map((hit) => hit.title)
const ids = (hits: { docId: string }[]) => hits.map((hit) => hit.docId)

function session(
  w: World,
  workspaceId: string,
  opts: { title: string; message?: string; actor?: UserRow; scheduled?: boolean; updated?: string; logged?: boolean },
) {
  const id = addSession(w.ctx, workspaceId, { actor: opts.actor ?? w.alice, status: "done", scheduled: opts.scheduled })
  if (opts.message) appendEvent(w.ctx, getSession(w.ctx, id)!, "user_msg", { text: opts.message })
  w.ctx.db.run("UPDATE sessions SET title = ?, updated = ? WHERE id = ?", opts.title, opts.updated ?? nowIso(), id)
  if (opts.logged !== false) upsertWorkspaceLog(w.ctx, id)
  return id
}

function countEmbeds(w: World, vector = unitVec(0)) {
  const texts: string[] = []
  w.ctx.embed = async ({ texts: asked }) => {
    texts.push(...asked)
    return { vectors: asked.map(() => vector) }
  }
  return texts
}

test("people find only the sessions of workspaces they belong to and the documents they may read", async () => {
  const w = world()
  session(w, w.teamWs, { title: "Falcon rollout", message: "Plan the falcon rollout" })
  session(w, w.aliceWs, { title: "Falcon diary", message: "My private falcon notes" })
  makeSource(w, "team-docs").add({ docId: "team", title: "Falcon runbook", body: "How falcon is deployed." })
  makeSource(w, "public-docs", { confidentiality: "PUBLIC", enabled: false }).add({ docId: "public", title: "Falcon launch", body: "Falcon is public." })
  makeSource(w, "carol-docs", { readers: [w.carol.id], enabled: false }).add({ docId: "carol", title: "Falcon secrets", body: "Only carol reads falcon." })

  const alice = await search(client(w.ctx, w.alice), "falcon")
  expect(titles(alice.sessions).sort()).toEqual(["Falcon diary", "Falcon rollout"])
  expect(ids(alice.documents).sort()).toEqual(["public", "team"])
  const bob = await search(client(w.ctx, w.bob), "falcon")
  expect(titles(bob.sessions)).toEqual(["Falcon rollout"])
  const carol = await search(client(w.ctx, w.carol), "falcon")
  expect(carol.sessions).toEqual([])
  expect(ids(carol.documents).sort()).toEqual(["carol", "public"])
  const admin = await search(client(w.ctx, w.root), "falcon")
  expect(admin.sessions).toEqual([])
  expect(ids(admin.documents)).toEqual(["public"])
})

test("searching in one workspace leaves out other workspaces and sources that are not enabled there", async () => {
  const w = world()
  session(w, w.teamWs, { title: "Falcon rollout", message: "falcon" })
  session(w, w.aliceWs, { title: "Falcon diary", message: "falcon" })
  makeSource(w, "enabled").add({ docId: "in", body: "falcon" })
  makeSource(w, "not-enabled", { confidentiality: "PUBLIC", enabled: false }).add({ docId: "out", body: "falcon" })
  const enabledButUnreadable = makeSource(w, "unreadable")
  enabledButUnreadable.add({ docId: "unreadable", body: "falcon" })
  w.ctx.db.run("DELETE FROM resource_acls WHERE resource_id = ?", enabledButUnreadable.id)
  w.ctx.db.run("UPDATE workspaces SET config_invalid = 1 WHERE id = ?", w.teamWs)

  const api = client(w.ctx, w.alice)
  const found = await search(api, "falcon", { scope: "workspace", workspace_id: w.teamWs })
  expect(found).toMatchObject({ scope: "workspace", workspaceId: w.teamWs })
  expect(titles(found.sessions)).toEqual(["Falcon rollout"])
  expect(ids(found.documents)).toEqual(["in"])

  for (const [who, workspaceId] of [
    [w.bob, w.aliceWs],
    [w.root, w.teamWs],
    [w.alice, "w_missing"],
  ] as const) {
    expect(await status(search(client(w.ctx, who), "falcon", { scope: "workspace", workspace_id: workspaceId }))).toBe(404)
  }
})

test("malformed searches are refused", async () => {
  const w = world()
  const api = client(w.ctx, w.alice)
  const bad: [string, Record<string, string>?][] = [
    [""],
    ["  \t\n "],
    ["-only -excluded"],
    ["bell\u0007"],
    ["delete\u007f"],
    ["nul\0"],
    ["あ".repeat(171)],
    ["falcon", { scope: "team" }],
    ["falcon", { scope: "workspace" }],
    ["falcon", { workspace_id: w.teamWs }],
    ["falcon", { types: "dofs" }],
    ["falcon", { limit: "0" }],
    ["falcon", { limit: "21" }],
    ["falcon", { limit: "2.5" }],
  ]
  for (const [q, params] of bad) expect(await status(search(api, q, params)), JSON.stringify([q, params])).toBe(400)
  expect(await status(api.json("GET", "/api/search"))).toBe(400)
  expect(await status(search(api, "two\nlines\there", { current_workspace_id: "w_missing" }))).toBe(200)
})

test("searches need the Console's own header, a same-origin page and a signed-in person", async () => {
  const w = world()
  const source = makeSource(w, "docs")
  source.add({ docId: "d", body: "falcon" })
  const api = client(w.ctx, w.alice)
  const paths = ["/api/search?q=falcon", `/api/search/document?data_source_id=${source.id}&doc_id=d`]
  for (const path of paths) {
    const ok = await api("GET", path, undefined, { "sec-fetch-site": "Same-Origin" })
    expect(ok.status).toBe(200)
    expect(ok.headers.get("cross-origin-resource-policy")).toBe("same-origin")
    expect(ok.headers.get("cache-control")).toBe("no-store")
    expect(ok.headers.get("x-content-type-options")).toBe("nosniff")
    expect((await api("GET", path, undefined, { "x-hortus": "" })).status).toBe(403)
    for (const site of ["cross-site", "same-site", "other"]) expect((await api("GET", path, undefined, { "sec-fetch-site": site })).status).toBe(403)
    expect((await client(w.ctx)("GET", path, undefined, { authorization: "Bearer token" })).status).toBe(401)
  }
})

test("a session that is not in the search index yet is found by its first message, title or ID", async () => {
  const w = world()
  const id = session(w, w.teamWs, { title: "Rate limits", message: "Compare token buckets with leaky buckets", logged: false })
  const api = client(w.ctx, w.alice)
  for (const q of ["leaky buckets", "rate limits", id]) {
    const found = await search(api, q)
    expect(found.sessions, q).toMatchObject([{ sessionId: id, workspaceName: "team-ws", matchSource: "live_session", snippet: null }])
    expect(found.matchMode).toBe("strict")
  }
  expect((await search(api, "leaky -token")).sessions).toEqual([])
  expect((await search(api, `${id} -token`)).sessions).toEqual([])
})

test("a session that moved on after it was indexed is found by its new title, unless its log has an excluded word", async () => {
  const w = world()
  const id = session(w, w.teamWs, { title: "Old name", message: "Something about walruses" })
  w.ctx.db.run("UPDATE sessions SET title = 'Penguin study', updated = '2999-01-01T00:00:00.000Z' WHERE id = ?", id)
  const api = client(w.ctx, w.alice)
  expect((await search(api, "penguin")).sessions).toMatchObject([{ sessionId: id, matchSource: "live_session" }])
  expect((await search(api, "penguin -walruses")).sessions).toEqual([])
  expect((await search(api, "walruses")).sessions).toMatchObject([{ sessionId: id, title: "Penguin study", matchSource: "lexical" }])
})

test("a finished session is found by the name a person gives it, and no longer by the old one", async () => {
  const w = world()
  const id = session(w, w.teamWs, { title: "Untitled task", message: "Something about walruses" })
  const unlogged = session(w, w.teamWs, { title: "Untitled draft", logged: false })
  renameSession(w.ctx, w.alice, id, "Billing migration")
  renameSession(w.ctx, w.alice, unlogged, "Shipping rollout")
  const api = client(w.ctx, w.alice)
  expect((await search(api, "billing")).sessions).toMatchObject([{ sessionId: id, title: "Billing migration", matchSource: "lexical" }])
  expect((await search(api, "untitled")).sessions).toEqual([])
  expect((await search(api, "shipping")).sessions).toMatchObject([{ sessionId: unlogged, matchSource: "live_session" }])
})

test("part of a word finds a session that is not in the search index yet, as it does one that is", async () => {
  const w = world()
  const id = session(w, w.teamWs, { title: "Deployment pipeline", logged: false })
  const api = client(w.ctx, w.alice)
  for (const q of ["deploy", "pipe", "deploy pipe"]) expect(await search(api, q), q).toMatchObject({ sessions: [{ sessionId: id }], unmatchedTerms: [] })
  expect((await search(api, "deploy zebra")).sessions).toEqual([])
  expect((await search(api, "pl")).sessions).toEqual([])
})

test("an exact session ID finds the session first, however old it is", async () => {
  const w = world()
  const old = session(w, w.teamWs, { title: "Ancient", updated: "2001-01-01T00:00:00.000Z" })
  for (let i = 0; i < 101; i++) addSession(w.ctx, w.teamWs, { actor: w.alice })
  session(w, w.teamWs, { title: "About it", message: `Look at ${old} again` })
  const embeds = countEmbeds(w)
  const found = await search(client(w.ctx, w.alice), old, { types: "sessions" })
  expect(titles(found.sessions)).toEqual(["Ancient", "About it"])
  expect((await search(client(w.ctx, w.carol), old)).sessions).toEqual([])
  expect(embeds).toEqual([])
})

test("a document with none of the words is found by meaning, and quoted or excluded words still apply", async () => {
  const w = world()
  const source = makeSource(w, "docs")
  source.add({ docId: "close", title: "Backoff", body: "Waiting longer between attempts.", ts: "2026-01-01" }, unitVec(0))
  source.add({ docId: "far", title: "Lunch", body: "Sandwiches on Friday." }, unitVec(5))
  const embeds = countEmbeds(w)
  const api = client(w.ctx, w.alice)

  const found = await search(api, "how retries behave")
  expect(found).toMatchObject({ searchMode: "hybrid", matchMode: "semantic", degradedReason: null, scanCapped: false })
  expect(found.documents).toMatchObject([
    { docId: "close", dataSourceId: source.id, dataSourceName: "docs", dataSourceKind: "push", matchSource: "semantic", hitStartLine: 1, hitEndLine: 1 },
  ])
  expect(found.documents[0]!.snippet).toBe("Waiting longer between attempts.")
  expect((await search(api, "how retries behave -longer")).documents).toEqual([])
  expect(ids((await search(api, 'how retries behave "between attempts"')).documents)).toEqual(["close"])
  expect(embeds).toHaveLength(2)

  const impossible = await search(api, 'some other question "never written"')
  expect(impossible).toMatchObject({ searchMode: "lexical_only", degradedReason: null, documents: [] })
  expect(embeds).toHaveLength(2)
})

test("quoted phrases, hashes and UUIDs are looked up by words alone, and code names only when they are found", async () => {
  const w = world()
  const source = makeSource(w, "docs")
  source.add({ docId: "d", body: "parseConfig reads the file. commit 4f2a9c1e" }, unitVec(0))
  const embeds = countEmbeds(w)
  const api = client(w.ctx, w.alice)
  for (const q of ['"no such phrase"', '"file the" reads', "4f2a9c1e", "deadbeef42", "123e4567-e89b-12d3-a456-426614174000", "parseConfig", "x"]) {
    expect((await search(api, q)).searchMode, q).toBe("lexical_only")
  }
  expect(embeds).toEqual([])
  expect((await search(api, "loadSettings")).searchMode).toBe("hybrid")
  expect(embeds).toHaveLength(1)
})

test("a quoted phrase whose characters take more room once normalized is still searched", async () => {
  const w = world()
  const source = makeSource(w, "docs")
  source.add({ docId: "d", body: "invoice from a company" }, unitVec(0))
  const embeds = countEmbeds(w)
  const found = await search(client(w.ctx, w.alice), `"${"\u337F".repeat(100)}" invoice`)
  expect(found).toMatchObject({ documents: [{ docId: "d" }], matchMode: "relaxed", searchMode: "lexical_only" })
  expect(embeds).toEqual([])
})

test("sessions and documents are searched separately, and loose matches give way to real ones", async () => {
  const w = world()
  session(w, w.teamWs, { title: "Weekly sync", message: "We discussed the budget" })
  const source = makeSource(w, "docs")
  source.add({ docId: "exact", title: "Kraken budget review", body: "kraken budget review notes" })
  const api = client(w.ctx, w.alice)
  const both = await search(api, "kraken budget review")
  expect(both.sessions).toEqual([])
  expect(ids(both.documents)).toEqual(["exact"])
  expect(both).toMatchObject({ matchMode: "strict", matchedTerms: ["kraken", "budget", "review"], unmatchedTerms: [] })
  const alone = await search(api, "kraken budget review", { types: "sessions" })
  expect(titles(alone.sessions)).toEqual(["Weekly sync"])
  expect(alone).toMatchObject({ matchMode: "relaxed", matchedTerms: ["budget"], unmatchedTerms: ["kraken", "review"] })
})

test("unused places for one kind of result go to the other, and more results are announced", async () => {
  const w = world()
  const source = makeSource(w, "docs")
  for (let i = 0; i < 25; i++) source.add({ docId: `d${i}`, body: `falcon note ${i}` })
  session(w, w.teamWs, { title: "Falcon one" })
  session(w, w.teamWs, { title: "Falcon two" })
  const api = client(w.ctx, w.alice)
  const all = await search(api, "falcon")
  expect([all.sessions.length, all.documents.length]).toEqual([2, 8])
  expect(all).toMatchObject({ sessionsHasMore: false, documentsHasMore: true })
  const documents = await search(api, "falcon", { types: "data_sources" })
  expect([documents.sessions.length, documents.documents.length]).toEqual([0, 20])
  for (let i = 0; i < 10; i++) session(w, w.teamWs, { title: `Falcon ${i}` })
  const full = await search(api, "falcon", { limit: "5" })
  expect([full.sessions.length, full.documents.length]).toEqual([3, 2])
  expect(full).toMatchObject({ sessionsHasMore: true, documentsHasMore: true })
})

test("between equal matches the current workspace comes first", async () => {
  const w = world()
  const here = session(w, w.teamWs, { title: "Falcon plan", updated: "2026-01-01T00:00:00.000Z", logged: false })
  const there = session(w, w.aliceWs, { title: "Falcon plan", updated: "2026-01-02T00:00:00.000Z", logged: false })
  const api = client(w.ctx, w.alice)
  const order = async (current?: string) => (await search(api, "falcon", current ? { current_workspace_id: current } : {})).sessions.map((hit) => hit.sessionId)
  expect(await order()).toEqual([there, here])
  expect(await order(w.teamWs)).toEqual([here, there])
})

test("results carry the live state of a session and where a document matched", async () => {
  const w = world()
  const id = session(w, w.teamWs, { title: "Falcon", message: "First line about\nfalcons" })
  for (const state of ["running", "running", "completed"]) {
    w.ctx.db.run(
      `INSERT INTO subagent_runs (id, session_id, workspace_id, created_parent_event_seq, last_parent_tool_call_id, execution_mode, mode, agent_name, description, prompt, model_tier, status, created, started, updated)
       VALUES (?, ?, ?, 0, 'call', 'background', 'plan', 'explore', 'd', 'p', 'fast', ?, '', '', '')`,
      newId("run"),
      id,
      w.teamWs,
      state,
    )
  }
  const source = makeSource(w, "docs", { integrity: "TAINTED" })
  const body = `${"filler line that is long enough to push the match down\n".repeat(20)}the falcon line\nend`
  source.add({ docId: "long", title: "T", author: "mika", body, attachments: [{ filename: "a.txt", mimeType: "text/plain", data: Buffer.from("a") }] })
  source.add({ docId: "titled", title: "Falcon", body: "nothing here" })
  source.add({ docId: "json", title: "J", body: JSON.stringify({ name: "falcon", pad: "x".repeat(600) }) })
  source.add({ docId: "empty", title: "Falcon empty", body: "" })

  const found = await search(client(w.ctx, w.alice), "falcon", { limit: "20" })
  expect(found.sessions).toMatchObject([{ sessionId: id, status: "done", mode: "plan", isScheduled: false, activeBackgroundCount: 2, matchSource: "lexical" }])
  expect(found.sessions[0]!.snippet).toContain("First line about falcons")
  const byId = Object.fromEntries(found.documents.map((hit) => [hit.docId, hit]))
  expect(byId.long).toMatchObject({ author: "mika", integrity: "TAINTED", attachmentCount: 1 })
  expect(byId.long!.hitStartLine).toBeLessThanOrEqual(21)
  expect(byId.long!.hitEndLine).toBeGreaterThanOrEqual(21)
  expect(byId.long!.snippet).not.toContain("[L")
  for (const docId of ["titled", "json", "empty"]) expect(byId[docId], docId).toMatchObject({ hitStartLine: null, hitEndLine: null })
  expect(byId.empty!.snippet).toBe("")
})

test("when more sources have vectors than one search reads, the search says it was cut short", async () => {
  const w = world()
  const first = makeSource(w, "first")
  first.add({ docId: "d", body: "seed" }, unitVec(0))
  const copy = (table: string, columns: string, from: string) => w.ctx.db.run(`INSERT INTO ${table} (${columns}) ${from}`)
  w.ctx.db.tx(() => {
    for (let i = 0; i < 256; i++) {
      copy(
        "data_sources",
        "id, name, kind, confidentiality, integrity, source_config, created, ingest_token_hash",
        `VALUES ('x${i}', 'x${i}', 'push', 'PUBLIC', 'CLEAN', '{}', '2020-01-01T00:00:00.000Z', 'x${i}')`,
      )
      copy(
        "data_source_documents",
        "data_source_id, doc_id, title, author, ts, integrity, body, metadata, updated, search_hash, chunks_dirty",
        `SELECT 'x${i}', doc_id, title, author, ts, integrity, body, metadata, updated, search_hash, 0 FROM data_source_documents WHERE data_source_id = '${first.id}'`,
      )
      copy(
        "data_source_chunks",
        "doc_rowid, data_source_id, chunk_index, char_start, char_end, line_start, line_end, content_sha256, embedding, embedding_model",
        `SELECT (SELECT id FROM data_source_documents WHERE data_source_id = 'x${i}'), 'x${i}', chunk_index, char_start, char_end, line_start, line_end, content_sha256, embedding, embedding_model
         FROM data_source_chunks WHERE data_source_id = '${first.id}'`,
      )
    }
  })
  countEmbeds(w, unitVec(9))
  const api = client(w.ctx, w.alice)
  expect(await search(api, "completely unrelated question")).toMatchObject({ scanCapped: true, searchMode: "hybrid", documents: [], matchMode: "none" })
  w.ctx.db.run("UPDATE data_source_chunks SET embedding = NULL, embedding_model = NULL WHERE data_source_id = 'x0'")
  expect(await search(api, "completely unrelated question")).toMatchObject({ scanCapped: false })
})

test("access lost while the query was being embedded takes those results away", async () => {
  const w = world()
  const source = makeSource(w, "docs")
  source.add({ docId: "d", body: "falcon wings" }, unitVec(0))
  session(w, w.teamWs, { title: "Falcon wings" })
  const api = client(w.ctx, w.bob)
  w.ctx.embed = async () => {
    removeGroupMember(w.ctx, w.root, w.team, w.bob.id)
    return { vectors: [unitVec(0)] }
  }
  expect(await search(api, "falcon wings question")).toMatchObject({ sessions: [], documents: [], degradedReason: null })
  const aliceApi = client(w.ctx, w.alice)
  w.ctx.embed = async () => {
    setResourceEnabled(w.ctx, w.alice, w.teamWs, "data_source", source.id, false)
    return { vectors: [unitVec(0)] }
  }
  const scoped = await search(aliceApi, "falcon wings question", { scope: "workspace", workspace_id: w.teamWs })
  expect(scoped.documents).toEqual([])
  expect(scoped.sessions).toHaveLength(1)
})

test("a search says why it could only compare words", async () => {
  const w = world()
  const source = makeSource(w, "docs")
  source.add({ docId: "d", body: "wings" }, unitVec(0))
  const api = client(w.ctx, w.alice)
  const reason = async (q = `question ${Math.random()}`) => (await search(api, `how do birds fly ${q}`)).degradedReason
  const embedding = w.ctx.config.data_source_search.embedding

  expect(await reason()).toBe("unavailable")
  w.ctx.embeddings.wake({ clearBreaker: true })
  w.ctx.embed = () => new Promise(() => {})
  expect(await reason()).toBe("timeout")
  countEmbeds(w)
  expect(await reason()).toBeNull()
  source.add({ docId: "new", body: "not embedded yet" })
  expect(await reason()).toBe("backfilling")
  expect((await search(api, '"wings"')).degradedReason).toBeNull()

  w.ctx.config.data_source_search.embedding = { ...embedding, mode: "api", provider: "openai", model: "text-embedding-3-small", dimensions: 768 }
  const key = w.ctx.embeddings.modelKey()!
  setDocVec(w.ctx, source.id, "d", unitVec(0), key)
  setDocVec(w.ctx, source.id, "new", unitVec(0), key)
  expect(await reason("again")).toBeNull()
  w.ctx.config.limits.global_daily_usd = 0
  expect(await reason()).toBe("budget_cap")
  setPaused(w.ctx, w.root, true)
  expect(await reason()).toBe("paused")
  expect(await reason("again")).toBeNull()
  setPaused(w.ctx, w.root, false)

  w.ctx.config.data_source_search.embedding = { ...embedding, mode: "off" }
  expect(await reason()).toBeNull()
  expect(await search(client(w.ctx, w.carol), "nothing to search")).toMatchObject({ degradedReason: null, sessions: [], documents: [] })
})

test("searching never records that a session was opened and writes no events", async () => {
  const w = world()
  session(w, w.teamWs, { title: "Falcon", message: "falcon" })
  const count = (table: string) => w.ctx.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)!.n
  const before = [count("session_events"), count("notifications"), count("session_accesses")]
  await search(client(w.ctx, w.alice), "falcon")
  expect([count("session_events"), count("notifications"), count("session_accesses")]).toEqual(before)
})

test("past sessions are searched by meaning too, and their log's own search lines are not shown", async () => {
  const w = world()
  const id = session(w, w.teamWs, { title: "Retries", message: "Waiting longer between attempts" })
  setDocVec(w.ctx, logSourceOf(w.ctx, w.teamWs), id, unitVec(0), MODEL_KEY)
  countEmbeds(w)
  const found = await search(client(w.ctx, w.alice), "backoff strategy")
  expect(found.sessions).toMatchObject([{ sessionId: id, matchSource: "semantic" }])
  expect(found.sessions[0]!.snippet!.length).toBeLessThanOrEqual(200)
})
