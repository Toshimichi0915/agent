import { expect, test } from "vitest"

import { dataSourceRead, dataSourceReadAttachment } from "../src/daemon/core/broker.ts"
import { attachmentsOf, createDataSource, getDataSource, updateDataSource, upsertDocument } from "../src/daemon/core/data-sources.ts"
import { setResourceEnabled } from "../src/daemon/core/resources.ts"
import type { LlmReply } from "../src/daemon/llm/index.ts"
import { addSession, world } from "./helpers.ts"

// The live node_modules (symlinked into the snapshot) no longer has `image-size`; vision is not under test here.

const clean = (): LlmReply => ({ content: [{ type: "text", text: "CLEAN" }], stopReason: "end_turn", tokensIn: 1, tokensOut: 1, usd: 0 })

test("a document whose source is made PRIVATE during its scan is not handed to the agent as public text", async () => {
  const { ctx, root, alice, team, teamWs } = world()
  const input = { name: "vendor", integrationId: null, confidentiality: "PUBLIC" as const, integrity: "TAINTED" as const, sourceConfig: "{}", acl: [] }
  const { id } = createDataSource(ctx, root, { kind: "push", ...input })
  upsertDocument(ctx, getDataSource(ctx, id)!, { docId: "d1", body: "reset link: https://vendor.example.com/reset?token=abc123" })
  setResourceEnabled(ctx, alice, teamWs, "data_source", id, true)
  const session = addSession(ctx, teamWs, { actor: alice, mode: "plan", status: "running" })
  ctx.llm = async () => {
    updateDataSource(ctx, root, id, { ...input, confidentiality: "PRIVATE", acl: [{ kind: "group", id: team }] })
    return clean()
  }

  const result = await dataSourceRead(ctx, session, { dataSourceId: id, docId: "d1" })
  expect(ctx.db.get("SELECT confidentiality FROM session_accesses WHERE session_id = ?", session)).toEqual({ confidentiality: "PRIVATE" })
  expect(result.public).not.toBe(true)
})

test("a text attachment of a PUBLIC data source counts as public like the document itself", async () => {
  const { ctx, root, alice, teamWs } = world()
  const { id } = createDataSource(ctx, root, {
    kind: "push",
    name: "docs",
    integrationId: null,
    confidentiality: "PUBLIC",
    integrity: "CLEAN",
    sourceConfig: "{}",
    acl: [],
  })
  upsertDocument(ctx, getDataSource(ctx, id)!, {
    docId: "d1",
    body: "see the attached notes",
    attachments: [{ filename: "notes.txt", mimeType: "text/plain", data: Buffer.from("changelog: https://docs.example.com/changes") }],
  })
  setResourceEnabled(ctx, alice, teamWs, "data_source", id, true)
  const session = addSession(ctx, teamWs, { actor: alice, mode: "plan", status: "running" })
  const [attachment] = attachmentsOf(ctx, id, "d1")

  expect((await dataSourceRead(ctx, session, { dataSourceId: id, docId: "d1" })).public).toBe(true)
  expect((await dataSourceReadAttachment(ctx, session, { dataSourceId: id, docId: "d1", attachmentId: attachment!.id })).public).toBe(true)
})
