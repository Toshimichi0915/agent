import { expect, test } from "vitest"

import { createDataSource, getDataSource, searchDocuments, upsertDocument } from "../src/daemon/core/data-sources.ts"
import { world } from "./helpers.ts"

function wiki() {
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
  upsertDocument(ctx, getDataSource(ctx, id)!, { docId: "d1", body: `${"lorem ipsum ".repeat(40)}ΤΟ ΣΥΣΤΗΜΑ v2 ΕΙΝΑΙ ΕΤΟΙΜΟ. ${"tail ".repeat(100)}` })
  return { ctx, id }
}

test("a capital Greek search word ending in sigma finds its exact text inside a longer word (short-word fallback)", () => {
  const { ctx, id } = wiki()

  expect(searchDocuments(ctx, [id], { q: "ΣΥΣ v2" })).toHaveLength(1)
})

test("the snippet of a full-text hit for a capital Greek word ending in sigma is placed on the match", () => {
  const { ctx, id } = wiki()

  const [hit] = searchDocuments(ctx, [id], { q: "ΣΥΣ" })

  expect(hit).toBeDefined()
  expect(hit!.snippet).toContain("ΣΥΣΤΗΜΑ")
})
