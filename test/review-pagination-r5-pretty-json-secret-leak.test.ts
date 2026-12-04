import { expect, test } from "vitest"
import { createDof, getDof, upsertDocument } from "../src/daemon/core/dofs.ts"
import { createCredential } from "../src/daemon/core/resources.ts"
import { getSession } from "../src/daemon/core/sessions.ts"
import { rollbackToPlan } from "../src/daemon/engine/approvals.ts"
import type { LlmCall } from "../src/daemon/llm/index.ts"
import { engineWorld, say, serve, use } from "./engine-helpers.ts"

const JSON_SECRET = '{"accessToken":"eyJhbGciOiJIUzI1NiJ9.SuperSecretPayload987654","refreshToken":"rt_9f8e7d6c5b4a3210"}'
const TOKEN_MARKER = "SuperSecretPayload987654"

test("web_fetch scrubs compact JSON secrets from storage_state localStorage before prettyJson reformats them", async () => {
  const w = engineWorld([])
  const credential = createCredential(w.ctx, w.alice, {
    scope: `group:${w.team}`,
    kind: "storage_state",
    name: "webapp-auth",
    description: "",
    confidentiality: "PRIVATE",
    acl: [],
    targetDomains: [],
    storageState: {
      cookies: [],
      origins: [{ origin: "https://app.example.com", localStorage: [{ name: "auth.session", value: JSON_SECRET }] }],
    },
  })
  w.enable("credential", credential)

  const piSeen: LlmCall[] = []
  const origLlm = w.ctx.llm
  w.ctx.llm = async (call) => {
    if (call.role === "pi_detector") piSeen.push(call)
    return origLlm(call)
  }

  await serve(w.ctx, (_req, res) => res.writeHead(200, { "content-type": "application/json" }).end(`{"session":${JSON_SECRET}}`))

  w.llm.script.push(use(["web_fetch", { url: "http://151.101.1.1/session.json" }]), say("Done."))
  const id = await w.start({ text: "fetch session json", entryMode: "direct_execution", credentialIds: [credential] })

  const output = String((await w.events(id)).find((e) => e.kind === "tool_result")!.output)
  expect(output).not.toContain(TOKEN_MARKER)
  expect(JSON.stringify(piSeen)).not.toContain(TOKEN_MARKER)
  expect(JSON.stringify(w.llm.calls.at(-1)!.messages)).not.toContain(TOKEN_MARKER)
})

test("dof_read and dof_read_attachment scrub compact JSON secrets before prettyJson reformats them", async () => {
  const w = engineWorld([say("Ready.")])
  const credential = createCredential(w.ctx, w.alice, {
    scope: `group:${w.team}`,
    kind: "env",
    name: "gcp-sa",
    description: "",
    confidentiality: "PRIVATE",
    acl: [],
    targetDomains: [],
    env: [{ key: "GCP_SA_JSON", value: JSON_SECRET, secret: true }],
  })
  w.enable("credential", credential)

  const { id: dofId } = createDof(w.ctx, w.root, {
    name: "incidents",
    kind: "push",
    integrationId: null,
    confidentiality: "PRIVATE",
    integrity: "TAINTED",
    sourceConfig: "{}",
    acl: [{ kind: "group", id: w.team }],
  })
  w.enable("dof", dofId)

  const payload = `{"leaked":${JSON_SECRET}}`
  upsertDocument(w.ctx, getDof(w.ctx, dofId)!, {
    docId: "inc-1",
    title: "Incident dump",
    body: payload,
    attachments: [{ filename: "dump.json", mimeType: "application/json", data: Buffer.from(payload) }],
  })

  const id = await w.start({ text: "start in execution", entryMode: "direct_execution", credentialIds: [credential] })
  rollbackToPlan(w.ctx, getSession(w.ctx, id)!, { userId: w.alice.id })

  const piSeen: LlmCall[] = []
  const origLlm = w.ctx.llm
  w.ctx.llm = async (call) => {
    if (call.role === "pi_detector") piSeen.push(call)
    return origLlm(call)
  }

  const attRow = w.ctx.db.get<{ id: string }>("SELECT id FROM dof_attachments WHERE dof_id = ? AND doc_id = 'inc-1'", dofId)!
  w.llm.script.push(
    use(
      ["dof_read", { dof_id: dofId, doc_id: "inc-1" }],
      ["dof_read_attachment", { dof_id: dofId, doc_id: "inc-1", attachment_id: attRow.id }],
    ),
    say("Done."),
  )
  await w.send(id, "read incident dump and attachment")

  const results = (await w.events(id)).filter((e) => e.kind === "tool_result").map((e) => String(e.output))
  expect(results).toHaveLength(2)
  for (const output of results) {
    expect(output).not.toContain(TOKEN_MARKER)
  }
  expect(JSON.stringify(piSeen)).not.toContain(TOKEN_MARKER)
  expect(JSON.stringify(w.llm.calls.at(-1)!.messages)).not.toContain(TOKEN_MARKER)
})
