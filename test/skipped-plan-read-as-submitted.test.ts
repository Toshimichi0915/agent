import { expect, test } from "vitest"

import { engineWorld, PLAN, say, use } from "./engine-helpers.ts"

test("a plan skipped because an earlier call in the same reply paused for approval tells the model it was not submitted and must be called again", async () => {
  const proposal = {
    name: "upstream-sync",
    prompt: "Check upstream.",
    mode: "plan",
    rrule: "FREQ=DAILY;INTERVAL=2",
    dtstart: "2030-01-07T09:00:00",
    tzid: "Asia/Tokyo",
  }
  const w = engineWorld([use(["request_schedule", proposal], ["submit_plan", { markdown: PLAN }]), say("done")], {})
  const id = await w.start({ text: "port it and keep it in sync" })
  expect(w.row(id).status).toBe("awaiting_approval")

  await w.decide(id, { decision: "approve" })
  const skipped = (await w.events(id)).find((e) => e.kind === "tool_result" && e.name === "submit_plan")
  expect(skipped).toMatchObject({ synthetic: true, output: expect.stringMatching(/^Not run: .*Call it again if you still need it\.$/) })
  expect(skipped!.output).not.toMatch(/paused for approval/)
  expect(JSON.stringify(w.llm.calls.at(-1)!.messages)).toContain(skipped!.output)
})
