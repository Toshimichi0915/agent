import { expect, test } from "vitest"

import { engineWorld, say, use } from "./engine-helpers.ts"

test("request_schedule accepts an RRULE: prefix like the HTTP API does, instead of failing after the review was paid for", async () => {
  const w = engineWorld([
    use([
      "request_schedule",
      {
        name: "weekly",
        prompt: "Check the build.",
        mode: "plan",
        rrule: "RRULE:FREQ=WEEKLY;BYDAY=MO;BYHOUR=9;BYMINUTE=0",
        dtstart: "2026-01-05T09:00:00",
        tzid: "Europe/Berlin",
      },
    ]),
    say("asked"),
  ])
  const id = await w.start({ text: "check the build every Monday morning" })
  const result = (await w.events(id)).find((e) => e.kind === "tool_result")
  expect(result?.output ?? "").not.toMatch(/single rule/)
  expect(w.pending(id)).toMatchObject({ kind: "schedule_register" })
})
