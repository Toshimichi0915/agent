import { expect, test } from "vitest"

import type { LlmReply } from "../src/daemon/llm/index.ts"
import { engineWorld, say } from "./engine-helpers.ts"

test("Compact context on a session that is aborted meanwhile answers 409, not a 502 model failure", async () => {
  const w = engineWorld([
    say("done"),
    (call) => new Promise<LlmReply>((_resolve, reject) => call.signal?.addEventListener("abort", () => reject(new Error("This operation was aborted")))),
  ])
  const id = await w.start({ text: "work" })

  const compacting = w.api
    .json("POST", `/api/sessions/${id}/compact`)
    .catch((error: { status: number; body: unknown }) => ({ status: error.status, body: error.body }))
  await expect.poll(() => w.llm.calls.length).toBe(2)
  await w.api.json("POST", `/api/sessions/${id}/abort`)

  // The user sees "The model request failed: This operation was aborted" with 502, as if the provider were down.
  expect(await compacting).toMatchObject({ status: 409 })
})
