import { expect, test } from "vitest"

import { createDataSource, getDataSource, upsertDocument } from "../src/daemon/core/data-sources.ts"
import { client } from "./client.ts"
import { world } from "./helpers.ts"

test("the push API deletes a document whose id contains a percent sign", async () => {
  const { ctx, root, team } = world()
  const { id, token } = createDataSource(ctx, root, {
    kind: "push",
    name: "p",
    integrationId: null,
    confidentiality: "PRIVATE",
    integrity: "CLEAN",
    sourceConfig: "{}",
    acl: [{ kind: "group", id: team }],
  })
  for (const docId of ["100% done", "a%2Fb"]) upsertDocument(ctx, getDataSource(ctx, id)!, { docId, body: "text" })

  for (const docId of ["100% done", "a%2Fb"]) {
    const res = await client(ctx).raw(`/api/data-sources/${id}/documents/${encodeURIComponent(docId)}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    })
    expect(res.status).toBe(200)
  }
  expect(ctx.db.all("SELECT doc_id FROM data_source_documents WHERE data_source_id = ?", id)).toEqual([])
})
