import { expect, test } from "vitest"

import { createDataSource, getDataSource, searchDocuments, upsertDocument } from "../src/daemon/core/data-sources.ts"
import { world } from "./helpers.ts"

test("a pushed document's timestamp with a UTC offset is filtered and sorted by the instant it names", () => {
  const { ctx, root } = world()
  const { id } = createDataSource(ctx, root, {
    kind: "push",
    name: "notes",
    integrationId: null,
    confidentiality: "PUBLIC",
    integrity: "CLEAN",
    sourceConfig: "{}",
    acl: [],
  })
  const dataSource = getDataSource(ctx, id)!
  upsertDocument(ctx, dataSource, { docId: "tokyo", ts: "2026-11-01T08:00:00+09:00", body: "release notes" })
  upsertDocument(ctx, dataSource, { docId: "utc", ts: "2026-11-01T01:00:00Z", body: "release notes" })

  expect(searchDocuments(ctx, [id], { q: "release", since: "2026-11-01T00:00:00Z" }).map((hit) => hit.docId)).toEqual(["utc"])
})
