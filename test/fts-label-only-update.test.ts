import { expect, test } from "vitest"

import { createDof, getDof, searchDocuments, updateDof, upsertDocument } from "../src/daemon/core/dofs.ts"
import { world } from "./helpers.ts"

test("marking a data source TAINTED does not rebuild the full-text index of every document (only title/author/body changes need it)", () => {
  const { ctx, root } = world()
  const input = { name: "docs", integrationId: null, confidentiality: "PUBLIC" as const, integrity: "CLEAN" as const, sourceConfig: "{}", acl: [] }
  const { id } = createDof(ctx, root, { ...input, kind: "push" })
  for (let i = 0; i < 20; i++) upsertDocument(ctx, getDof(ctx, id)!, { docId: `doc-${i}`, title: `title ${i}`, body: `runbook ${i} `.repeat(500) })
  const segments = () => ctx.db.get<{ n: number; bytes: number }>("SELECT COUNT(*) AS n, coalesce(SUM(length(block)), 0) AS bytes FROM dof_search_fts_data")!
  const before = segments()

  updateDof(ctx, root, id, { ...input, integrity: "TAINTED" })

  expect(searchDocuments(ctx, [id], { q: "runbook" })).toHaveLength(20)
  expect(segments()).toEqual(before)
})
