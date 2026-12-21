import { expect, test } from "vitest"

import { setResourceEnabled } from "../src/daemon/core/resources.ts"
import { createSchedule, type ScheduleInput } from "../src/daemon/engine/schedules.ts"
import { engineWorld, say, use } from "./engine-helpers.ts"
import { envCredential } from "./helpers.ts"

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

test("switching a command check to an address check does not carry the command's credentials into the request", async () => {
  const w = engineWorld()
  const token = envCredential(w.ctx, w.alice, `group:${w.team}`, "deploy")
  setResourceEnabled(w.ctx, w.alice, w.teamWs, "credential", token, true)
  const id = createSchedule(w.ctx, w.alice, w.teamWs, {
    ...HEALTH,
    checkKind: "command",
    checkCommand: "./probe.sh",
    checkConfig: null,
    checkCredentialIds: [token],
  })
  w.llm.script.push(
    use(["request_schedule_update", { schedule: id, check_kind: "http", check_config: { url: "http://151.101.1.1/health" }, reason: "simpler" }]),
    say("asked"),
  )
  const session = await w.start({ text: "check the address instead" })

  const payload = JSON.parse(w.pending(session)!.payload) as Payload
  expect(payload.schedule.checkCredentialIds).toEqual([])
})
