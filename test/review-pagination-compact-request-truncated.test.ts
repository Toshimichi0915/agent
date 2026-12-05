import { expect, test } from "vitest"

import { COMPACTION_REQUEST } from "../src/daemon/engine/prompt.ts"
import { engineWorld, say, use } from "./engine-helpers.ts"

test("overflow compaction does not truncate COMPACTION_REQUEST itself when shortening history", async () => {
  const shortLine = "x".repeat(220)
  const w = engineWorld(
    [use(["Read", { path: "a.txt" }], ["Read", { path: "b.txt" }], ["Read", { path: "c.txt" }]), say("SUMMARY: read three files"), say("Done.")],
    {
      read: () => ({ content: `     1\t${shortLine}`, totalLines: 1, uploads: [] }),
    },
  )
  const scripted = w.ctx.llm
  let overflowed = false
  w.ctx.llm = async (call) => {
    const isCompaction = JSON.stringify(call.messages.at(-1) ?? "").includes("Your context is being compacted")
    if (call.role === "agent" && !isCompaction && !overflowed && w.llm.calls.length === 1) {
      overflowed = true
      throw new Error("400 prompt is too long: 210000 tokens > 200000 maximum")
    }
    return scripted(call)
  }

  await w.start({ text: "read a, b, c" })
  const compactionCall = w.llm.calls.find((call) => JSON.stringify(call.messages.at(-1) ?? "").includes("Your context is being compacted"))
  expect(compactionCall).toBeDefined()
  const lastBlock = compactionCall!.messages.at(-1)!.content.at(-1)!
  expect(lastBlock).toEqual({ type: "text", text: COMPACTION_REQUEST })
})
