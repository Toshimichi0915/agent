import { expect, test } from "vitest"

import { createDof, getDof, upsertDocument } from "../src/daemon/core/dofs.ts"
import { client } from "./client.ts"
import { world } from "./helpers.ts"

test("the push API deletes a document whose id contains a percent sign", async () => {
  const { ctx, root, team } = world()
  const { id, token } = createDof(ctx, root, {
    kind: "push",
    name: "p",
    integrationId: null,
    confidentiality: "PRIVATE",
    integrity: "CLEAN",
    sourceConfig: "{}",
    acl: [{ kind: "group", id: team }],
  })
  for (const docId of ["100% done", "a%2Fb"]) upsertDocument(ctx, getDof(ctx, id)!, { docId, body: "text" })

  for (const docId of ["100% done", "a%2Fb"]) {
    const res = await client(ctx).raw(`/api/dofs/${id}/documents/${encodeURIComponent(docId)}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}` },
    })
    expect(res.status).toBe(200)
  }
  expect(ctx.db.all("SELECT doc_id FROM dof_documents WHERE dof_id = ?", id)).toEqual([])
})
