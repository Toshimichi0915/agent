import { expect, test } from "vitest"

import { engineWorld, use } from "./engine-helpers.ts"

test("a schedule_register approval card carries the next five firing times the approver is meant to see", async () => {
  const proposal = {
    name: "weekly-report",
    prompt: "Write the weekly report.",
    mode: "plan",
    rrule: "FREQ=WEEKLY;BYDAY=MO;BYHOUR=9;BYMINUTE=0",
    dtstart: "2030-01-07T09:00:00",
    tzid: "Europe/Berlin",
  }
  const w = engineWorld([use(["request_schedule", proposal])], {})
  const id = await w.start({ text: "set up a weekly report" })
  const approval = (await w.detail(id)).approvals.find((a) => a.status === "pending")!
  expect(approval.kind).toBe("schedule_register")
  expect((approval.payload.schedule as { upcoming?: string[] }).upcoming).toEqual([
    "2030-01-07T08:00:00.000Z",
    "2030-01-14T08:00:00.000Z",
    "2030-01-21T08:00:00.000Z",
    "2030-01-28T08:00:00.000Z",
    "2030-02-04T08:00:00.000Z",
  ])
})
