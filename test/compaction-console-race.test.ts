import { expect, test } from "vitest"

import type { LlmReply } from "../src/daemon/llm/index.ts"
import { engineWorld, say } from "./engine-helpers.ts"
import { envCredential } from "./helpers.ts"

function held() {
  let release: (reply: LlmReply) => void = () => {}
  const reply = new Promise<LlmReply>((resolve) => (release = resolve))
  return { reply, release }
}

test("a Compact context that finishes after a Console Rollback + Enter Execution does not carry the discarded Execution context past the rollback", async () => {
  const summary = held()
  const w = engineWorld([say("deployed with the old approach"), () => summary.reply, say("fresh start")])
  const id = await w.start({ text: "deploy it", entryMode: "direct_execution" })
  expect(w.row(id).status).toBe("waiting")

  const compacting = w.api.json("POST", `/api/sessions/${id}/compact`).catch((error: Error) => error)
  await expect.poll(() => w.llm.calls.length).toBe(2)

  // While the summary is being written, the user rolls back (discarding Execution's context) and fast-switches again.
  await w.api.json("POST", `/api/sessions/${id}/rollback`)
  await w.api.json("POST", `/api/sessions/${id}/enter-execution`, { text: "", credentialIds: [], mcpServerIds: [] })
  expect(w.row(id).mode).toBe("execution")

  summary.release(say("SUMMARY OF THE DISCARDED EXECUTION PHASE"))
  await compacting
  await w.send(id, "start over")

  // The rollback said "Execution's context was discarded", yet the stale summary is replayed after it.
  expect(JSON.stringify(w.llm.calls[2]!.messages)).not.toContain("SUMMARY OF THE DISCARDED EXECUTION PHASE")
})

test("a Compact context that finishes after a Console Add credential does not hide the credential notice from the model", async () => {
  const summary = held()
  const w = engineWorld([say("done"), () => summary.reply, say("ok")], {
    bash: () => ({ exitCode: 0, signal: null, timedOut: false, output: "", omittedBytes: 0 }),
  })
  const credential = envCredential(w.ctx, w.alice, `group:${w.team}`, "deploy")
  w.enable("credential", credential)
  const id = await w.start({ text: "work", entryMode: "direct_execution" })

  const compacting = w.api.json("POST", `/api/sessions/${id}/compact`)
  await expect.poll(() => w.llm.calls.length).toBe(2)
  await w.api.json("POST", `/api/sessions/${id}/credentials`, { credentialId: credential })
  summary.release(say("SUMMARY"))
  await expect(compacting).rejects.toThrow("the session changed")
  await w.send(id, "use it")

  // The notice was appended before the checkpoint, so replay (which starts at the checkpoint) drops it.
  expect(JSON.stringify(w.llm.calls[2]!.messages)).toContain('Credential \\"deploy\\" is now available')
})
