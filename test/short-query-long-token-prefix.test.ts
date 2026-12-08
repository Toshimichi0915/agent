import { expect, test } from "vitest"

import { createDof, getDof, searchDocuments, upsertDocument } from "../src/daemon/core/dofs.ts"
import { world } from "./helpers.ts"

test("a longer non-ASCII word next to a short word must match the whole word, not just its first two letters", () => {
  const { ctx, root } = world()
  const { id } = createDof(ctx, root, {
    kind: "push",
    name: "wiki",
    integrationId: null,
    confidentiality: "PUBLIC",
    integrity: "CLEAN",
    sourceConfig: "{}",
    acl: [],
  })
  const dof = getDof(ctx, id)!
  upsertDocument(ctx, dof, { docId: "cafe", body: "We go to the Café every Friday." })
  upsertDocument(ctx, dof, { docId: "cache", body: "We go and clear the cache every Friday." })

  expect(searchDocuments(ctx, [id], { q: "go café" }).map((hit) => hit.docId)).toEqual(["cafe"])
})
