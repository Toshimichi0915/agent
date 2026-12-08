import { expect, test } from "vitest"

import { createDof, getDof, upsertDocument } from "../src/daemon/core/dofs.ts"
import { createCredential } from "../src/daemon/core/resources.ts"
import { getSession } from "../src/daemon/core/sessions.ts"
import { rollbackToPlan } from "../src/daemon/engine/approvals.ts"
import type { LlmCall } from "../src/daemon/llm/index.ts"
import { PAGE_BYTES } from "../src/shared/exec.ts"
import { engineWorld, say, use } from "./engine-helpers.ts"

const SECRET = "db-pass&token-secret-val"
const JSON_ESCAPED_SECRET = SECRET.replace("&", "\\u0026")

test("dof_read and dof_read_attachment scrub JSON-escaped secrets decoded by prettyJson before 20 KB line truncation and PI scanning", async () => {
  const w = engineWorld([say("Ready.")])
  const credential = createCredential(w.ctx, w.alice, {
    scope: `group:${w.team}`,
    kind: "env",
    name: "db",
    description: "",
    confidentiality: "PRIVATE",
    acl: [],
    targetDomains: [],
    env: [{ key: "DB_SECRET", value: SECRET, secret: true }],
  })
  w.enable("credential", credential)

  const { id: dofId } = createDof(w.ctx, w.root, {
    name: "api-logs",
    kind: "push",
    integrationId: null,
    confidentiality: "PRIVATE",
    integrity: "TAINTED",
    sourceConfig: "{}",
    acl: [{ kind: "group", id: w.team }],
  })
  w.enable("dof", dofId)

  const linePrefixBytes = 7 + '  "payload": "'.length
  const padLen = PAGE_BYTES - 64 - linePrefixBytes - 12
  const compactJson = `{"payload":"${"a".repeat(padLen)}${JSON_ESCAPED_SECRET}${"b".repeat(5000)}"}`
  upsertDocument(w.ctx, getDof(w.ctx, dofId)!, {
    docId: "go-json-dump",
    title: "API JSON dump",
    body: compactJson,
    attachments: [{ filename: "dump.json", mimeType: "application/json", data: Buffer.from(compactJson) }],
  })

  const id = await w.start({ text: "start in execution", entryMode: "direct_execution", credentialIds: [credential] })
  rollbackToPlan(w.ctx, getSession(w.ctx, id)!, { userId: w.alice.id })

  const piSeen: LlmCall[] = []
  const origLlm = w.ctx.llm
  w.ctx.llm = async (call) => {
    if (call.role === "pi_detector") piSeen.push(call)
    return origLlm(call)
  }

  const attRow = w.ctx.db.get<{ id: string }>("SELECT id FROM dof_attachments WHERE dof_id = ? AND doc_id = 'go-json-dump'", dofId)!
  w.llm.script.push(
    use(
      ["dof_read", { dof_id: dofId, doc_id: "go-json-dump", start_line: 2 }],
      ["dof_read_attachment", { dof_id: dofId, doc_id: "go-json-dump", attachment_id: attRow.id, start_line: 2 }],
    ),
    say("Done."),
  )
  await w.send(id, "read the JSON dump and attachment")

  const results = (await w.events(id)).filter((e) => e.kind === "tool_result").map((e) => String(e.output))
  expect(results).toHaveLength(2)
  for (const output of results) {
    expect(output).not.toContain(SECRET.slice(0, 12))
  }
  expect(JSON.stringify(piSeen)).not.toContain(SECRET.slice(0, 12))
  expect(JSON.stringify(w.llm.calls.at(-1)!.messages)).not.toContain(SECRET.slice(0, 12))
})
