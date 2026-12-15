import { expect, test } from "vitest"

import { createDataSource, getDataSource, searchDocuments, updateDataSource, upsertDocument } from "../src/daemon/core/data-sources.ts"
import { world } from "./helpers.ts"

test("marking a data source TAINTED does not rebuild the full-text index of every document (only title/author/body changes need it)", () => {
  const { ctx, root } = world()
  const input = { name: "docs", integrationId: null, confidentiality: "PUBLIC" as const, integrity: "CLEAN" as const, sourceConfig: "{}", acl: [] }
  const { id } = createDataSource(ctx, root, { ...input, kind: "push" })
  for (let i = 0; i < 20; i++) upsertDocument(ctx, getDataSource(ctx, id)!, { docId: `doc-${i}`, title: `title ${i}`, body: `runbook ${i} `.repeat(500) })
  const segments = () =>
    ctx.db.get<{ n: number; bytes: number }>("SELECT COUNT(*) AS n, coalesce(SUM(length(block)), 0) AS bytes FROM data_source_search_fts_data")!
  const before = segments()

  updateDataSource(ctx, root, id, { ...input, integrity: "TAINTED" })

  expect(searchDocuments(ctx, [id], { q: "runbook" })).toHaveLength(20)
  expect(segments()).toEqual(before)
})
