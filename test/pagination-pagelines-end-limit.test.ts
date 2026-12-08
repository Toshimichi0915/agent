import { expect, test } from "vitest"

import { dofRead } from "../src/daemon/core/broker.ts"
import { createDof, getDof, upsertDocument } from "../src/daemon/core/dofs.ts"
import { setResourceEnabled } from "../src/daemon/core/resources.ts"
import { pageLines } from "../src/shared/exec.ts"
import { addSession, world } from "./helpers.ts"
import { fakeLlm } from "./platform.ts"

test("pageLines and dof_read honor limit even when end_line is also specified", async () => {
  const body = Array.from({ length: 100 }, (_, i) => `line-${i + 1}`).join("\n")
  const page = pageLines(body, { start: 1, end: 80, limit: 10 })
  expect(page.shownEnd).toBe(10)
  expect(page.content.split("\n")).toHaveLength(10)

  const w = world()
  fakeLlm(w.ctx)
  const { id } = createDof(w.ctx, w.root, {
    name: "notes",
    kind: "push",
    integrationId: null,
    confidentiality: "PRIVATE",
    integrity: "CLEAN",
    sourceConfig: "{}",
    acl: [{ kind: "group", id: w.team }],
  })
  setResourceEnabled(w.ctx, w.alice, w.teamWs, "dof", id, true)
  upsertDocument(w.ctx, getDof(w.ctx, id)!, { docId: "d1", body })
  const session = addSession(w.ctx, w.teamWs, { actor: w.alice })

  const res = await dofRead(w.ctx, session, { dofId: id, docId: "d1", startLine: 1, endLine: 80, limit: 10 })
  expect(res.text).toContain("lines: 1-10 of 100")
  expect(res.text).toContain("start_line=11")
  expect(res.text).not.toContain("line-11")
})
