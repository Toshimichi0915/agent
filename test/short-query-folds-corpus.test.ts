import { expect, test } from "vitest"

import { createDataSource, getDataSource, searchDocuments, upsertDocument } from "../src/daemon/core/data-sources.ts"
import { fold } from "../src/daemon/db/index.ts"
import { world } from "./helpers.ts"

test("a two-letter Cyrillic query does not run the JavaScript case fold over every document in scope", () => {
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
  const body = "the quick brown fox jumps over the lazy dog. ".repeat(4000)
  for (let i = 0; i < 300; i++) upsertDocument(ctx, dataSource, { docId: `d${i}`, body })
  upsertDocument(ctx, dataSource, { docId: "ai", body: "Обзор: ии в продакшене" })
  let folded = 0
  ctx.db.raw.function("fold", { deterministic: true }, (text: unknown) => {
    if (typeof text !== "string") return text
    folded += text.length
    return fold(text)
  })

  expect(searchDocuments(ctx, [id], { q: "ИИ" }).map((hit) => hit.docId)).toEqual(["ai"])

  expect(folded).toBeLessThan(10 * body.length)
})
