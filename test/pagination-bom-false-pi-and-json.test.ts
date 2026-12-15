import { expect, test } from "vitest"

import { dataSourceRead, dataSourceReadAttachment } from "../src/daemon/core/broker.ts"
import { createDataSource, getDataSource, upsertDocument } from "../src/daemon/core/data-sources.ts"
import { setResourceEnabled } from "../src/daemon/core/resources.ts"
import { prettyJson } from "../src/shared/exec.ts"
import { engineWorld, say, serve, use } from "./engine-helpers.ts"
import { addSession, world } from "./helpers.ts"
import { fakeLlm } from "./platform.ts"

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf])

test("web_fetch does not falsely flag a UTF-8 BOM text page as prompt injection when paginating or searching", async () => {
  const w = engineWorld([
    use(["web_fetch", { url: "http://151.101.1.1/notes.txt" }], ["web_fetch", { url: "http://151.101.1.1/notes.txt", pattern: "Hello" }]),
    say("Done."),
  ])
  w.llm.detector = "CLEAN"
  await serve(w.ctx, (_req, res) => {
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8" }).end(Buffer.concat([UTF8_BOM, Buffer.from("Hello world\nSecond line\n")]))
  })

  const id = await w.start({ text: "read http://151.101.1.1/notes.txt" })
  const results = (await w.events(id)).filter((e) => e.kind === "tool_result")
  const access = w.ctx.db.get<{ pi_flagged: number }>("SELECT pi_flagged FROM session_accesses WHERE session_id = ? AND source_kind = 'web'", id)!

  expect(results).toHaveLength(2)
  for (const result of results) {
    expect(String(result.output)).toContain("Hello world")
    expect(String(result.output)).not.toContain("<system-warning>")
  }
  expect(access.pi_flagged).toBe(0)
})

test("prettyJson, web_fetch, data_source_read, and data_source_read_attachment format UTF-8 BOM compact JSON without false prompt-injection warnings", async () => {
  const compact = JSON.stringify({ status: "ok", items: Array.from({ length: 20 }, (_, i) => ({ id: i, name: `item-${i}` })) })
  const bomJson = `\uFEFF${compact}`
  const bomBytes = Buffer.concat([UTF8_BOM, Buffer.from(compact)])

  const formatted = prettyJson(bomJson, "application/json")
  expect(formatted.split("\n").length).toBeGreaterThan(5)
  expect(formatted).not.toContain("\uFEFF")

  const w = engineWorld([use(["web_fetch", { url: "http://151.101.1.1/data.json" }]), say("Done.")])
  w.llm.detector = "CLEAN"
  await serve(w.ctx, (_req, res) => {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" }).end(bomBytes)
  })
  const webSession = await w.start({ text: "read http://151.101.1.1/data.json" })
  const webResult = (await w.events(webSession)).find((e) => e.kind === "tool_result")!
  const webAccess = w.ctx.db.get<{ pi_flagged: number }>("SELECT pi_flagged FROM session_accesses WHERE session_id = ? AND source_kind = 'web'", webSession)!
  expect(String(webResult.output).split("\n").length).toBeGreaterThan(5)
  expect(String(webResult.output)).not.toContain("<system-warning>")
  expect(webAccess.pi_flagged).toBe(0)

  const { ctx, root, alice, team, teamWs } = world()
  fakeLlm(ctx)
  const { id: dataSourceId } = createDataSource(ctx, root, {
    name: "exports",
    kind: "push",
    integrationId: null,
    confidentiality: "PUBLIC",
    integrity: "CLEAN",
    sourceConfig: "{}",
    acl: [{ kind: "group", id: team }],
  })
  setResourceEnabled(ctx, alice, teamWs, "data_source", dataSourceId, true)
  upsertDocument(ctx, getDataSource(ctx, dataSourceId)!, {
    docId: "bom-json",
    title: "BOM JSON",
    body: bomJson,
    attachments: [{ filename: "data.json", mimeType: "application/json", data: bomBytes }],
  })
  const attRow = ctx.db.get<{ id: string }>("SELECT id FROM data_source_attachments WHERE data_source_id = ? AND doc_id = 'bom-json'", dataSourceId)!
  const sessionId = addSession(ctx, teamWs, { actor: alice })

  const docRes = await dataSourceRead(ctx, sessionId, { dataSourceId, docId: "bom-json" })
  const attRes = await dataSourceReadAttachment(ctx, sessionId, { dataSourceId, docId: "bom-json", attachmentId: attRow.id })

  expect(docRes.text.split("\n").length).toBeGreaterThan(10)
  expect(docRes.text).not.toContain("<system-warning>")
  expect(attRes.text.split("\n").length).toBeGreaterThan(10)
  expect(attRes.text).not.toContain("<system-warning>")
})
