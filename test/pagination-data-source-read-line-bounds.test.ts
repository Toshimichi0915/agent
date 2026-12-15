import { expect, test } from "vitest"

import { dataSourceRead, dataSourceReadAttachment } from "../src/daemon/core/broker.ts"
import { createDataSource, getDataSource, upsertDocument } from "../src/daemon/core/data-sources.ts"
import { setResourceEnabled } from "../src/daemon/core/resources.ts"
import { engineWorld, say, use } from "./engine-helpers.ts"
import { addSession, world } from "./helpers.ts"
import { fakeLlm } from "./platform.ts"

test("data_source_read and data_source_read_attachment reject end_line < start_line before PI scanning or recording a PRIVATE/TAINTED access", async () => {
  const w = engineWorld([])
  const { id: dataSourceId } = createDataSource(w.ctx, w.root, {
    name: "private-notes",
    kind: "push",
    integrationId: null,
    confidentiality: "PRIVATE",
    integrity: "TAINTED",
    sourceConfig: "{}",
    acl: [{ kind: "group", id: w.team }],
  })
  w.enable("data_source", dataSourceId)

  upsertDocument(w.ctx, getDataSource(w.ctx, dataSourceId)!, {
    docId: "spec",
    title: "Spec",
    body: Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join("\n"),
    attachments: [{ filename: "notes.txt", mimeType: "text/plain", data: Buffer.from(Array.from({ length: 20 }, (_, i) => `att ${i + 1}`).join("\n")) }],
  })
  const attRow = w.ctx.db.get<{ id: string }>("SELECT id FROM data_source_attachments WHERE data_source_id = ? AND doc_id = 'spec'", dataSourceId)!

  let piCalls = 0
  const origLlm = w.ctx.llm
  w.ctx.llm = async (call) => {
    if (call.role === "pi_detector") piCalls++
    return origLlm(call)
  }

  w.llm.script.push(
    use(
      ["data_source_read", { data_source_id: dataSourceId, doc_id: "spec", start_line: 10, end_line: 5 }],
      ["data_source_read_attachment", { data_source_id: dataSourceId, doc_id: "spec", attachment_id: attRow.id, start_line: 10, end_line: 5 }],
    ),
    say("Fixed."),
  )
  const id = await w.start({ text: "read the spec" })

  const results = (await w.events(id)).filter((e) => e.kind === "tool_result") as { isError: boolean; invalid?: boolean; refused?: boolean; output: string }[]
  expect(results).toHaveLength(2)
  for (const result of results) {
    expect(result).toMatchObject({ isError: true, refused: true, invalid: true })
    expect(result.output).not.toContain("lines: 10-5")
  }
  expect(piCalls).toBe(0)
  const accesses = w.ctx.db.all("SELECT * FROM session_accesses WHERE session_id = ? AND source_kind = 'data_source'", id)
  expect(accesses).toHaveLength(0)
})

test("data_source_read and data_source_read_attachment do not report inverted lines: 1-0 of 0 for empty documents or attachments", async () => {
  const { ctx, root, alice, team, teamWs } = world()
  fakeLlm(ctx)
  const { id: dataSourceId } = createDataSource(ctx, root, {
    name: "docs",
    kind: "push",
    integrationId: null,
    confidentiality: "PUBLIC",
    integrity: "CLEAN",
    sourceConfig: "{}",
    acl: [{ kind: "group", id: team }],
  })
  setResourceEnabled(ctx, alice, teamWs, "data_source", dataSourceId, true)
  upsertDocument(ctx, getDataSource(ctx, dataSourceId)!, {
    docId: "empty",
    title: "Empty doc",
    body: "",
    attachments: [{ filename: "empty.txt", mimeType: "text/plain", data: Buffer.alloc(0) }],
  })
  const attRow = ctx.db.get<{ id: string }>("SELECT id FROM data_source_attachments WHERE data_source_id = ? AND doc_id = 'empty'", dataSourceId)!
  const sessionId = addSession(ctx, teamWs, { actor: alice })

  const docRes = await dataSourceRead(ctx, sessionId, { dataSourceId, docId: "empty" })
  const attRes = await dataSourceReadAttachment(ctx, sessionId, { dataSourceId, docId: "empty", attachmentId: attRow.id })

  expect(docRes.text).not.toContain("lines: 1-0 of 0")
  expect(attRes.text).not.toContain("lines: 1-0 of 0")
})
