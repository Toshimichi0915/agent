import { expect, test } from "vitest"
import { createUpload } from "../src/daemon/core/uploads.ts"
import type { LlmCall, LlmReply } from "../src/daemon/llm/index.ts"
import { world } from "./helpers.ts"
import { reviewContext } from "./review-step2-helpers.ts"

test("a 64 KB text upload in a single-byte legacy encoding (KOI8-R) is sent to the detector instead of being flagged unscanned", async () => {
  const w = world(reviewContext())
  const calls: LlmCall[] = []
  w.ctx.llm = async (call): Promise<LlmReply> => {
    calls.push(call)
    return { content: [{ type: "text", text: "CLEAN", citations: null }], stopReason: "end_turn", tokensIn: 10, tokensOut: 1, usd: 0 }
  }
  const word = Buffer.from([0xf0, 0xd2, 0xc9, 0xd7, 0xc5, 0xd4, 0x20])
  const line = Buffer.concat([...Array.from({ length: 12 }, () => word), Buffer.from("\n")])
  const data = Buffer.concat(Array.from({ length: Math.ceil((64 * 1024) / line.length) }, () => line))

  const id = await createUpload(w.ctx, w.bob, w.teamWs, { filename: "letter-koi8r.txt", mimeType: "text/plain", data })

  expect(calls).toHaveLength(1)
  expect(w.ctx.db.get<{ pi_flagged: number }>("SELECT pi_flagged FROM workspace_uploads WHERE id = ?", id)!.pi_flagged).toBe(0)
})
