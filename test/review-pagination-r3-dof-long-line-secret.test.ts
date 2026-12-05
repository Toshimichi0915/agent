import { expect, test } from "vitest"

import { createDof, getDof, upsertDocument } from "../src/daemon/core/dofs.ts"
import { getSession } from "../src/daemon/core/sessions.ts"
import { rollbackToPlan } from "../src/daemon/engine/approvals.ts"
import type { LlmCall } from "../src/daemon/llm/index.ts"
import { PAGE_BYTES } from "../src/shared/exec.ts"
import { engineWorld, say, use } from "./engine-helpers.ts"
import { envCredential } from "./helpers.ts"

const SECRET = "deploy-TOKEN-secret-value"

test("dof_read and dof_read_attachment scrub approved secrets from an earlier Execution phase before 20 KB line truncation and PI scanning", async () => {
  const w = engineWorld([say("Ready.")])
  const credential = envCredential(w.ctx, w.alice, `group:${w.team}`, "deploy")
  w.enable("credential", credential)

  const { id: dofId } = createDof(w.ctx, w.root, {
    name: "logs",
    kind: "push",
    integrationId: null,
    confidentiality: "PRIVATE",
    integrity: "TAINTED",
    sourceConfig: "{}",
    acl: [{ kind: "group", id: w.team }],
  })
  w.enable("dof", dofId)

  const cutAt = PAGE_BYTES - 7 - 64
  const longLine = `${"a".repeat(cutAt - 12)}${SECRET}${"b".repeat(5000)}\n`
  upsertDocument(w.ctx, getDof(w.ctx, dofId)!, {
    docId: "bundle",
    title: "Minified log",
    body: longLine,
    attachments: [{ filename: "dump.txt", mimeType: "text/plain", data: Buffer.from(longLine) }],
  })

  const id = await w.start({ text: "start in execution", entryMode: "direct_execution", credentialIds: [credential] })
  rollbackToPlan(w.ctx, getSession(w.ctx, id)!, { userId: w.alice.id })

  const piSeen: LlmCall[] = []
  const origLlm = w.ctx.llm
  w.ctx.llm = async (call) => {
    if (call.role === "pi_detector") piSeen.push(call)
    return origLlm(call)
  }

  const attRow = w.ctx.db.get<{ id: string }>("SELECT id FROM dof_attachments WHERE dof_id = ? AND doc_id = 'bundle'", dofId)!
  w.llm.script.push(
    use(["dof_read", { dof_id: dofId, doc_id: "bundle" }], ["dof_read_attachment", { dof_id: dofId, doc_id: "bundle", attachment_id: attRow.id }]),
    say("Done."),
  )
  await w.send(id, "read the log and its attachment")

  const results = (await w.events(id)).filter((e) => e.kind === "tool_result").map((e) => String(e.output))
  expect(results).toHaveLength(2)
  for (const output of results) {
    expect(output).not.toContain(SECRET.slice(0, 12))
  }
  expect(JSON.stringify(piSeen)).not.toContain(SECRET.slice(0, 12))
  expect(JSON.stringify(w.llm.calls.at(-1)!.messages)).not.toContain(SECRET.slice(0, 12))
})
