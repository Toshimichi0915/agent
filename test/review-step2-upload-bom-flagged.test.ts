import { expect, test } from "vitest"
import { createUpload } from "../src/daemon/core/uploads.ts"
import type { LlmCall, LlmReply } from "../src/daemon/llm/index.ts"
import { world } from "./helpers.ts"
import { reviewContext } from "./review-step2-helpers.ts"

test("an ordinary UTF-8 CSV with a byte-order mark (Excel's \"CSV UTF-8\" export) is not flagged as a prompt injection", async () => {
  const w = world(reviewContext())
  const calls: LlmCall[] = []
  w.ctx.llm = async (call): Promise<LlmReply> => {
    calls.push(call)
    return { content: [{ type: "text", text: "CLEAN", citations: null }], stopReason: "end_turn", tokensIn: 10, tokensOut: 1, usd: 0 }
  }
  const csv = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("name,amount\nAlice,10\nBob,20\n")])
  const id = await createUpload(w.ctx, w.bob, w.teamWs, { filename: "report.csv", mimeType: "text/csv", data: csv })

  expect(w.ctx.db.get<{ pi_flagged: number }>("SELECT pi_flagged FROM workspace_uploads WHERE id = ?", id)!.pi_flagged).toBe(0)
  expect(calls.length).toBe(1)
})
