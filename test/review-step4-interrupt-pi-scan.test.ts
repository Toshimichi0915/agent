import { expect, test } from "vitest"

import { engineWorld, say, use } from "./engine-helpers.ts"

test("Interrupt Turn cancels a prompt-injection scan in flight, so the user's next message runs right away", async () => {
  const w = engineWorld([use(["browser_snapshot", {}]), say("answer to the next message")], {
    browser: () => ({ url: "https://example.com/", text: "page text" }) as never,
  })
  const scripted = w.ctx.llm
  let detectorSignal: AbortSignal | undefined
  let detectorStarted = false
  // The detector model is slow (provider degraded): it only ends when its request is aborted.
  w.ctx.llm = (call) => {
    if (call.role !== "pi_detector") return scripted(call)
    detectorStarted = true
    detectorSignal = call.signal
    return new Promise((_resolve, reject) => call.signal?.addEventListener("abort", () => reject(new Error("aborted"))))
  }

  const { id } = await w.api.json<{ id: string }>("POST", `/api/workspaces/${w.teamWs}/sessions`, { text: "look at the page", entryMode: "direct_execution" })
  await expect.poll(() => detectorStarted).toBe(true)

  await w.api.json("POST", `/api/sessions/${id}/interrupt`)
  await w.api.json("POST", `/api/sessions/${id}/messages`, { text: "never mind, just answer" })
  await new Promise((resolve) => setTimeout(resolve, 200))

  // The interrupted run is still registered as the session's Turn, waiting on a model call that nothing cancels,
  // so the new message sits in "queued" (with no queue reason) for as long as the detector request takes.
  expect(detectorSignal).toBeDefined()
  expect(w.row(id).status).toBe("waiting")
  expect(w.llm.calls.length).toBe(2)
})
