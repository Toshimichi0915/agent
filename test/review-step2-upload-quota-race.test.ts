import { expect, test } from "vitest"

import type { LlmReply } from "../src/daemon/llm/index.ts"
import { client, ORIGIN } from "./client.ts"
import { world } from "./helpers.ts"

test("uploads sent at the same time can't together push a workspace past its quota", async () => {
  const w = world()
  w.ctx.llm = async (): Promise<LlmReply> => {
    await new Promise((resolve) => setTimeout(resolve, 200))
    return { content: [{ type: "text", text: "CLEAN" }], stopReason: "end_turn", tokensIn: 1, tokensOut: 1, usd: 0 }
  }
  w.ctx.db.run("UPDATE workspaces SET quota_mb = 1 WHERE id = ?", w.teamWs)

  const send = async (name: string) => {
    const form = new FormData()
    form.set("file", new File(["a".repeat(600 * 1024)], name, { type: "text/plain" }))
    const res = await client(w.ctx, w.bob).raw(`/api/workspaces/${w.teamWs}/uploads`, {
      method: "POST",
      body: form,
      headers: { origin: ORIGIN, host: "localhost:7443", "x-hortus": "1" },
    })
    return res.status
  }
  const statuses = await Promise.all([send("one.txt"), send("two.txt"), send("three.txt")])

  expect(statuses.filter((status) => status === 200)).toHaveLength(1)
  expect(statuses.filter((status) => status === 507)).toHaveLength(2)
})
