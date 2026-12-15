import { expect, test } from "vitest"

import { dataSourceRead } from "../src/daemon/core/broker.ts"
import { createDataSource, getDataSource, upsertDocument } from "../src/daemon/core/data-sources.ts"
import { setResourceEnabled } from "../src/daemon/core/resources.ts"
import { pageLines } from "../src/shared/exec.ts"
import { addSession, world } from "./helpers.ts"
import { fakeLlm } from "./platform.ts"

test("pageLines and data_source_read honor limit even when end_line is also specified", async () => {
  const body = Array.from({ length: 100 }, (_, i) => `line-${i + 1}`).join("\n")
  const page = pageLines(body, { start: 1, end: 80, limit: 10 })
  expect(page.shownEnd).toBe(10)
  expect(page.content.split("\n")).toHaveLength(10)

  const w = world()
  fakeLlm(w.ctx)
  const { id } = createDataSource(w.ctx, w.root, {
    name: "notes",
    kind: "push",
    integrationId: null,
    confidentiality: "PRIVATE",
    integrity: "CLEAN",
    sourceConfig: "{}",
    acl: [{ kind: "group", id: w.team }],
  })
  setResourceEnabled(w.ctx, w.alice, w.teamWs, "data_source", id, true)
  upsertDocument(w.ctx, getDataSource(w.ctx, id)!, { docId: "d1", body })
  const session = addSession(w.ctx, w.teamWs, { actor: w.alice })

  const res = await dataSourceRead(w.ctx, session, { dataSourceId: id, docId: "d1", startLine: 1, endLine: 80, limit: 10 })
  expect(res.text).toContain("lines: 1-10 of 100")
  expect(res.text).toContain("start_line=11")
  expect(res.text).not.toContain("line-11")
})
