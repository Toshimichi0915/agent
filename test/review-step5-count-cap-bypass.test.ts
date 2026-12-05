import { expect, test } from "vitest"

import { createSchedule, type ScheduleInput } from "../src/daemon/engine/schedules.ts"
import { world } from "./helpers.ts"

const BASE: ScheduleInput = {
  name: "hourly",
  prompt: "Check the queue.",
  mode: "plan",
  credentialIds: [],
  mcpServerIds: [],
  rrule: "FREQ=HOURLY",
  dtstart: "2030-01-01T00:00:00",
  tzid: "UTC",
  maxRuntimeMin: 20,
  enabled: true,
}

test.each(["FREQ=HOURLY;COUNT=1;COUNT=15000", "FREQ=HOURLY;COUNT=+15000", "FREQ=HOURLY;COUNT= 15000"])(
  "a COUNT over 1000 written as %s is refused like COUNT=15000",
  (rrule) => {
    const { ctx, alice, teamWs } = world()
    expect(() => createSchedule(ctx, alice, teamWs, { ...BASE, rrule: "FREQ=HOURLY;COUNT=15000" })).toThrow(/count up to 1000 runs/)
    expect(() => createSchedule(ctx, alice, teamWs, { ...BASE, rrule })).toThrow(/count up to 1000 runs/)
  },
)
