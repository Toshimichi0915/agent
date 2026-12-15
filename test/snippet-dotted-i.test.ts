import { expect, test } from "vitest"

import { createDataSource, getDataSource, searchDocuments, upsertDocument } from "../src/daemon/core/data-sources.ts"
import { world } from "./helpers.ts"

test("a search hit in Turkish text with many capital dotted I still gets a snippet around the matching word", () => {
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
  upsertDocument(ctx, getDataSource(ctx, id)!, { docId: "d1", body: `${"İ ".repeat(200)}deployment notes are here. ${"tail ".repeat(100)}` })

  const [hit] = searchDocuments(ctx, [id], { q: "deployment" })

  expect(hit).toBeDefined()
  expect(hit!.snippet).toContain("deployment")
})

test("the short-word fallback also places the snippet on the match after many capital dotted I", () => {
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
  upsertDocument(ctx, getDataSource(ctx, id)!, { docId: "d1", body: `${"İ ".repeat(200)}Go deployment notes. ${"tail ".repeat(100)}` })

  const [hit] = searchDocuments(ctx, [id], { q: "Go deployment" })

  expect(hit).toBeDefined()
  expect(hit!.snippet).toContain("Go deployment")
})
