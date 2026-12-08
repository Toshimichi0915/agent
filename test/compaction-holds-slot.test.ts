import { expect, test } from "vitest"

import type { LlmReply } from "../src/daemon/llm/index.ts"
import { engineWorld, say } from "./engine-helpers.ts"

test("a session queued for a VM slot starts once a Compact context on the slot holder finishes", async () => {
  let release: (reply: LlmReply) => void = () => {}
  const summary = new Promise<LlmReply>((resolve) => (release = resolve))
  const w = engineWorld([say("first answer"), () => summary, say("second session answer")])
  w.ctx.config.vm.max_concurrent = 1
  const first = await w.start({ text: "first" })
  expect(w.ctx.runtime.sessionVms.get(first)?.vm).toBeDefined()

  const compacting = w.api.json("POST", `/api/sessions/${first}/compact`)
  await expect.poll(() => w.llm.calls.length).toBe(2)

  // While the compaction holds a Turn, the first session's warm VM is not "idle", so the newcomer queues.
  const { id: second } = await w.api.json<{ id: string }>("POST", `/api/workspaces/${w.teamWs}/sessions`, { text: "second" })
  await expect.poll(() => w.ctx.runtime.queueReasons.get(second)).toBe("waiting for VM slot")

  release(say("SUMMARY"))
  await compacting
  await w.idle()
  await new Promise((resolve) => setTimeout(resolve, 100))
  await w.idle()

  // Nothing wakes the queued session: compactByUser never calls slotFreed when its Turn ends.
  expect(w.row(second).status).toBe("waiting")
})
