import { expect, test } from "vitest"

import { createDof, getDof, searchDocuments, upsertDocument } from "../src/daemon/core/dofs.ts"
import { world } from "./helpers.ts"

test("a search hit whose case differs outside ASCII still gets a snippet around the matching word", () => {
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
  upsertDocument(ctx, getDof(ctx, id)!, { docId: "d1", body: `${"filler text ".repeat(100)}Die Übersicht der Releases steht hier.` })

  const [hit] = searchDocuments(ctx, [id], { q: "übersicht" })

  expect(hit).toBeDefined()
  expect(hit!.snippet.toLowerCase()).toContain("übersicht")
})
