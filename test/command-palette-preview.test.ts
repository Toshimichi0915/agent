import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { deleteDataSource, deleteDocument, updateDataSource } from "../src/daemon/core/data-sources.ts"
import { setPaused } from "../src/daemon/core/egress.ts"
import { setResourceEnabled } from "../src/daemon/core/resources.ts"
import { client, status } from "./client.ts"
import { addSession, world, type World } from "./helpers.ts"
import { logSourceOf, makeSource, preview } from "./search-helpers.ts"

const numbered = (n: number) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join("\n")
const attachmentPath = (dataSourceId: string, docId: string, id: string) =>
  `/api/search/attachment?${new URLSearchParams({ data_source_id: dataSourceId, doc_id: docId, attachment_id: id })}`

function withAttachment(w: World, data = Buffer.from("hello"), filename = "notes 計画.txt") {
  const source = makeSource(w, "docs")
  source.add({ docId: "a/b", title: "With file", body: "text", attachments: [{ filename, mimeType: "text/html", data }] })
  const row = w.ctx.db.get<{ id: string; sha256: string }>("SELECT id, sha256 FROM data_source_attachments WHERE data_source_id = ?", source.id)!
  return { source, ...row, path: attachmentPath(source.id, "a/b", row.id), file: join(w.ctx.paths.dataSourceBlobs, source.id, row.sha256) }
}

test("a document is shown in pages that can be read forwards, backwards and around one line", async () => {
  const w = world()
  const source = makeSource(w, "docs")
  source.add({
    docId: "long",
    title: "Long",
    author: "mika",
    ts: "2026-01-02T03:04:05Z",
    body: `${numbered(1000)}\n`,
    metadata: { source_url: "https://example.com/x" },
  })
  const api = client(w.ctx, w.alice)
  const at = (params: Record<string, string> = {}) => preview(api, source.id, "long", params)

  const start = await at()
  expect(start).toMatchObject({
    dataSourceId: source.id,
    dataSourceName: "docs",
    dataSourceKind: "push",
    docId: "long",
    title: "Long",
    author: "mika",
    sourceUrl: "https://example.com/x",
    prettyPrintedJson: false,
    startLine: 1,
    endLine: 400,
    totalLines: 1000,
    hasMoreBefore: false,
    hasMoreAfter: true,
    truncatedByBytes: false,
  })
  expect(start.lines[399]).toBe("line 400")
  expect(await at({ start_line: "901" })).toMatchObject({ startLine: 901, endLine: 1000, hasMoreBefore: true, hasMoreAfter: false })
  expect(await at({ start_line: "1001" })).toMatchObject({ startLine: 1001, endLine: 0, lines: [], hasMoreBefore: true, hasMoreAfter: false })
  expect(await at({ end_line: "500" })).toMatchObject({ startLine: 101, endLine: 500, hasMoreBefore: true, hasMoreAfter: true })
  expect(await at({ end_line: "9999", limit: "10" })).toMatchObject({ startLine: 991, endLine: 1000, hasMoreAfter: false })
  expect(await at({ focus_line: "500" })).toMatchObject({ startLine: 485, endLine: 884 })
  expect(await at({ focus_line: "500", limit: "1" })).toMatchObject({ startLine: 500, endLine: 500, lines: ["line 500"] })
  expect(await at({ focus_line: "5000", limit: "5" })).toMatchObject({ startLine: 998, endLine: 1000 })
})

test("a page stays within 64 KB, still reaches the matched line and cuts one huge line at a whole character", async () => {
  const w = world()
  const source = makeSource(w, "docs")
  const wide = "あ".repeat(10_000)
  source.add({ docId: "wide", body: Array.from({ length: 40 }, () => wide).join("\n") })
  source.add({ docId: "huge", body: `${"あ".repeat(30_000)}\nafter` })
  source.add({ docId: "json", body: JSON.stringify({ list: Array.from({ length: 300 }, (_, i) => i) }) })
  source.add({ docId: "empty", body: "" })
  const api = client(w.ctx, w.alice)

  expect(await preview(api, source.id, "wide")).toMatchObject({ startLine: 1, endLine: 2, truncatedByBytes: false, hasMoreAfter: true })
  expect(await preview(api, source.id, "wide", { end_line: "20" })).toMatchObject({ startLine: 19, endLine: 20 })
  expect(await preview(api, source.id, "wide", { focus_line: "20" })).toMatchObject({ startLine: 20, endLine: 21 })
  for (const params of [{}, { end_line: "1" }, { focus_line: "1" }] as Record<string, string>[]) {
    const huge = await preview(api, source.id, "huge", params)
    expect(huge).toMatchObject({ startLine: 1, endLine: 1, totalLines: 2, truncatedByBytes: true, hasMoreAfter: true })
    expect(huge.lines[0]).toMatch(/^あ+$/)
    expect(Buffer.byteLength(huge.lines[0]!)).toBeLessThanOrEqual(64 * 1024)
  }
  expect(await preview(api, source.id, "json")).toMatchObject({ prettyPrintedJson: true, totalLines: 304 })
  expect(await preview(api, source.id, "empty", { focus_line: "3" })).toMatchObject({
    startLine: 1,
    endLine: 0,
    totalLines: 0,
    lines: [],
    hasMoreBefore: false,
    hasMoreAfter: false,
  })
})

test("only documents a person may read can be opened, by the source's ID and never from session logs", async () => {
  const w = world()
  const { source, path } = withAttachment(w)
  expect(await status(preview(client(w.ctx, w.bob), source.id, "a/b"))).toBe(200)
  for (const who of [w.carol, w.root]) {
    const api = client(w.ctx, who)
    expect(await status(preview(api, source.id, "a/b"))).toBe(404)
    expect((await api("GET", path)).status).toBe(404)
  }
  const api = client(w.ctx, w.alice)
  expect(await status(preview(api, "docs", "a/b"))).toBe(404)
  expect(await status(preview(api, source.id, "missing"))).toBe(404)
  expect(await status(preview(api, logSourceOf(w.ctx, w.teamWs), addSession(w.ctx, w.teamWs)))).toBe(404)
  const bad: Record<string, string>[] = [
    { limit: "401" },
    { limit: "x" },
    { start_line: "0" },
    { start_line: "1", end_line: "2" },
    { focus_line: "-1" },
    { doc_id: " " },
    { doc_id: "a\0b" },
  ]
  for (const params of bad) expect(await status(preview(api, source.id, "a/b", params)), JSON.stringify(params)).toBe(400)
  expect(await status(preview(api, source.id, "計".repeat(400)))).toBe(404)
})

test("a document only links to a plain web address", async () => {
  const w = world()
  const source = makeSource(w, "docs")
  const api = client(w.ctx, w.alice)
  const links: [unknown, string | null][] = [
    ["http://example.com/a", "http://example.com/a"],
    ["javascript:alert(1)", null],
    ["https://user:pass@example.com/", null],
    ["not a link", null],
    [42, null],
  ]
  for (const [given, shown] of links) {
    source.add({ docId: "d", body: "x", metadata: { source_url: given } })
    expect((await preview(api, source.id, "d")).sourceUrl).toBe(shown)
  }
})

test("a preview lists the workspaces that can plan with the document, the current one first", async () => {
  const w = world()
  const source = makeSource(w, "docs", { confidentiality: "PUBLIC" })
  source.add({ docId: "d", body: "x" })
  setResourceEnabled(w.ctx, w.alice, w.aliceWs, "data_source", source.id, true)
  const api = client(w.ctx, w.alice)
  const listed = async (current?: string) => (await preview(api, source.id, "d", current ? { current_workspace_id: current } : {})).eligibleWorkspaces
  expect(await listed()).toEqual([
    { id: w.aliceWs, name: "alice-ws", ownerLabel: "alice" },
    { id: w.teamWs, name: "team-ws", ownerLabel: "team" },
  ])
  expect((await listed(w.teamWs)).map((x) => x.id)).toEqual([w.teamWs, w.aliceWs])
  w.ctx.db.run("UPDATE workspaces SET config_invalid = 1 WHERE id = ?", w.aliceWs)
  expect((await listed()).map((x) => x.id)).toEqual([w.teamWs])
  setResourceEnabled(w.ctx, w.alice, w.teamWs, "data_source", source.id, false)
  expect(await listed()).toEqual([])
  expect((await preview(api, source.id, "d")).paused).toBe(false)
  setPaused(w.ctx, w.root, true)
  expect((await preview(api, source.id, "d")).paused).toBe(true)
})

test("an attachment is only ever downloaded, with headers that keep it from running", async () => {
  const w = world()
  const { source, id, path, file } = withAttachment(w)
  const api = client(w.ctx, w.alice)
  expect((await preview(api, source.id, "a/b")).attachments).toEqual([{ id, filename: "notes 計画.txt", mimeType: "text/html", sizeBytes: 5 }])
  const res = await api("GET", path, undefined, { "x-hortus": "", "sec-fetch-site": "same-origin" })
  expect(await res.text()).toBe("hello")
  expect(Object.fromEntries(res.headers)).toMatchObject({
    "content-type": "application/octet-stream",
    "content-disposition": "attachment; filename*=UTF-8''notes%20%E8%A8%88%E7%94%BB.txt",
    "content-security-policy": "sandbox; default-src 'none'",
    "cross-origin-resource-policy": "same-origin",
    "referrer-policy": "no-referrer",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  })
  expect((await api("GET", path, undefined, { "sec-fetch-site": "cross-site" })).status).toBe(403)
  expect((await api("GET", attachmentPath(source.id, "other", id))).status).toBe(404)
  expect((await api("GET", `/api/search/attachment?data_source_id=${source.id}&doc_id=d`)).status).toBe(400)

  rmSync(file)
  expect((await api("GET", path)).status).toBe(404)
  writeFileSync(join(w.ctx.paths.home, "secret"), "secret")
  symlinkSync(join(w.ctx.paths.home, "secret"), file)
  expect((await api("GET", path)).status).toBe(404)
  rmSync(file)
  mkdirSync(file)
  expect((await api("GET", path)).status).toBe(404)
  w.ctx.db.run("UPDATE data_source_attachments SET sha256 = '../../secret', blob_path = '../secret' WHERE id = ?", id)
  expect((await api("GET", path)).status).toBe(404)
})

test("a download stops when the document is deleted or the person may no longer read the source", async () => {
  const w = world()
  const endings: ((source: ReturnType<typeof makeSource>) => unknown)[] = [
    (source) => deleteDocument(w.ctx, source.id, "a/b"),
    (source) => deleteDataSource(w.ctx, w.root, source.id),
    (source) =>
      updateDataSource(w.ctx, w.root, source.id, {
        name: "docs",
        integrationId: null,
        confidentiality: "PRIVATE",
        integrity: "CLEAN",
        sourceConfig: "{}",
        acl: [{ kind: "user", id: w.carol.id }],
      }),
  ]
  for (const end of endings) {
    const { source, path } = withAttachment(w, Buffer.alloc(8 * 1024 * 1024, 1))
    const api = client(w.ctx, w.alice)
    const reader = (await api("GET", path)).body!.getReader()
    await reader.read()
    expect(w.ctx.runtime.searchRequests.size).toBe(1)
    end(source)
    const rest = async () => {
      while (!(await reader.read()).done);
    }
    await expect(rest()).rejects.toThrow()
    expect(w.ctx.runtime.searchRequests.size).toBe(0)
    if (w.ctx.db.get("SELECT 1 FROM data_sources WHERE id = ?", source.id)) deleteDataSource(w.ctx, w.root, source.id)
  }
  const { path } = withAttachment(w, Buffer.alloc(1024 * 1024, 1))
  expect((await (await client(w.ctx, w.alice)("GET", path)).arrayBuffer()).byteLength).toBe(1024 * 1024)
  await new Promise((resolve) => setImmediate(resolve))
  expect(w.ctx.runtime.searchRequests.size).toBe(0)
})
