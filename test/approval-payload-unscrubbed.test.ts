import { expect, test } from "vitest"

import { engineWorld, use } from "./engine-helpers.ts"
import { envCredential } from "./helpers.ts"

test("a secret the agent writes into a request's reason is redacted on the approval card too", async () => {
  const w = engineWorld([], { bash: () => ({ exitCode: 0, signal: null, timedOut: false, output: "", omittedBytes: 0 }) })
  const credential = envCredential(w.ctx, w.alice, `group:${w.team}`, "deploy")
  w.enable("credential", credential)
  const secret = "deploy-TOKEN-secret-value"
  w.llm.script.push(use(["Bash", { command: "env" }]), use(["request_plan_rollback", { reason: `the token ${secret} is rejected by the server` }]))
  const id = await w.start({ text: "go", entryMode: "direct_execution", credentialIds: [credential] })
  expect(w.row(id).status).toBe("awaiting_approval")

  const detail = await w.detail(id)
  // The tool_call event is scrubbed ...
  expect(JSON.stringify(detail.events)).not.toContain(secret)
  // ... but the approval row (shown to every workspace member in the snapshot and session detail) is not.
  expect(JSON.stringify(detail.approvals)).not.toContain(secret)
  expect(w.pending(id)!.payload).not.toContain(secret)
})
