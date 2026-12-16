import { expect, test } from "vitest"

import { createDataSource, getDataSource, searchDocuments, upsertDocument } from "../src/daemon/core/data-sources.ts"
import { isLinderaLoaded } from "../src/daemon/core/search-text.ts"
import { world } from "./helpers.ts"

test("pure-ASCII indexing and search never load lindera-wasm until CJK text is encountered", () => {
  expect(isLinderaLoaded()).toBe(false)

  const { ctx, root } = world()
  const { id } = createDataSource(ctx, root, {
    kind: "push",
    name: "ascii-docs",
    integrationId: null,
    confidentiality: "PUBLIC",
    integrity: "CLEAN",
    sourceConfig: "{}",
    acl: [],
  })
  const ds = getDataSource(ctx, id)!

  upsertDocument(ctx, ds, {
    docId: "d1",
    title: "Release v2.14.0-rc.3",
    author: "Alice",
    ts: "2026-03-01T12:00:00Z",
    body: "Fixed useSessionHydration timeout at 1500ms and err_quota_0% handling.",
  })
  expect(isLinderaLoaded()).toBe(false)

  const hits = searchDocuments(ctx, [id], { q: "useSessionHydration 1500ms err_quota_0%" })
  expect(hits.map((h) => h.docId)).toEqual(["d1"])
  expect(isLinderaLoaded()).toBe(false)

  upsertDocument(ctx, ds, {
    docId: "d2",
    title: "デプロイ手順",
    body: "サーバーの設定を確認して再起動する。",
  })
  expect(isLinderaLoaded()).toBe(true)
})
