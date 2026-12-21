import { expect, test } from "vitest"

import { createSchedule, type ScheduleInput } from "../src/daemon/engine/schedules.ts"
import { engineWorld, say, use } from "./engine-helpers.ts"

const HEALTH: ScheduleInput = {
  name: "health",
  mode: "script",
  prompt: "",
  credentialIds: [],
  mcpServerIds: [],
  rrule: "FREQ=MINUTELY",
  dtstart: "2026-01-01T00:00:00",
  tzid: "UTC",
  maxRuntimeMin: 30,
  enabled: true,
  checkKind: "http",
  checkConfig: { url: "http://151.101.1.1/health" },
}

type Payload = { schedule: { checkConfig: { url?: string; expectSubstring?: string }; checkCredentialIds: string[] }; review: { credentials: string[] } }

test("a new check_config replaces the current one entirely, so an address check needs its address again", async () => {
  const w = engineWorld()
  const id = createSchedule(w.ctx, w.alice, w.teamWs, HEALTH)
  const change = (config: object) => use(["request_schedule_update", { schedule: id, check_config: config, reason: "look for ok" }])
  w.llm.script.push(change({ expect_substring: "ok" }), change({ url: "http://151.101.1.1/health", expect_substring: "ok" }), say("asked"))
  const session = await w.start({ text: "make the health check also look for ok" })

  const result = (await w.events(session)).find((e) => e.kind === "tool_result") as { isError?: boolean; output: string }
  expect(result).toMatchObject({ isError: true, output: expect.stringContaining("full web address") })
  const payload = JSON.parse(w.pending(session)!.payload) as Payload
  expect(payload.schedule.checkConfig).toMatchObject({ url: "http://151.101.1.1/health", expectSubstring: "ok" })
})
