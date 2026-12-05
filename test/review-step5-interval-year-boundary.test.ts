import { expect, test } from "vitest"

import { createSchedule, firingsAfter, type ScheduleInput } from "../src/daemon/engine/schedules.ts"
import { world } from "./helpers.ts"

const ODD_DAYS = Array.from({ length: 16 }, (_, i) => 2 * i + 1).join(",")

test("a rule whose only too-close pair of runs is at the turn of the year is refused", () => {
  const { ctx, alice, teamWs } = world()
  const spec: ScheduleInput = {
    name: "year-end",
    prompt: "Check the build.",
    mode: "plan",
    credentialIds: [],
    mcpServerIds: [],
    rrule: `FREQ=YEARLY;BYMONTH=1,12;BYMONTHDAY=${ODD_DAYS};BYHOUR=0,23;BYMINUTE=0,58`,
    dtstart: "2030-02-01T00:00:00",
    tzid: "UTC",
    maxRuntimeMin: 20,
    enabled: true,
  }
  const firings = firingsAfter(spec, new Date("2030-12-31T22:00:00Z"), 3)
  expect(firings.map((firing) => firing.toISOString())).toEqual(["2030-12-31T23:00:00.000Z", "2030-12-31T23:58:00.000Z", "2031-01-01T00:00:00.000Z"])
  expect(() => createSchedule(ctx, alice, teamWs, spec)).toThrow(/at most once every 5 minutes/)
})
