import { expect, test } from "vitest"

import { createDataSource, getDataSource, searchDocuments, upsertDocument } from "../src/daemon/core/data-sources.ts"
import { world } from "./helpers.ts"

test("a longer non-ASCII word next to a short word must match the whole word, not just its first two letters", () => {
  const { ctx, root } = world()
  const { id } = createDataSource(ctx, root, {
    kind: "push",
    name: "wiki",
    integrationId: null,
    confidentiality: "PUBLIC",
    integrity: "CLEAN",
    sourceConfig: "{}",
    acl: [],
  })
  const dataSource = getDataSource(ctx, id)!
  upsertDocument(ctx, dataSource, { docId: "cafe", body: "We go to the Café every Friday." })
  upsertDocument(ctx, dataSource, { docId: "cache", body: "We go and clear the cache every Friday." })

  expect(searchDocuments(ctx, [id], { q: "go café" }).map((hit) => hit.docId)).toEqual(["cafe"])
})
