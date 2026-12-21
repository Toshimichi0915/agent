import { expect, test } from "vitest"

import type { Ctx } from "../src/daemon/context.ts"
import type { ScheduleRow } from "../src/daemon/db/rows.ts"
import { operatorCheck } from "../src/daemon/engine/checks.ts"
import { createSchedule, scheduleSettings, updateSchedule } from "../src/daemon/engine/schedules.ts"
import { engineWorld, serve } from "./engine-helpers.ts"

const rowOf = (ctx: Ctx, id: string) => ctx.db.get<ScheduleRow>("SELECT * FROM schedules WHERE id = ?", id)!

test("a full check run by hand that started a run reports it, even when the schedule is renamed while the output is scanned", async () => {
  const { ctx, alice, teamWs } = engineWorld([])
  await serve(ctx, (_req, res) => res.writeHead(503, { "content-type": "text/plain" }).end("down"))
  const id = createSchedule(ctx, alice, teamWs, {
    name: "health",
    mode: "plan",
    prompt: "Find out why the API fails.",
    credentialIds: [],
    mcpServerIds: [],
    rrule: "FREQ=MINUTELY",
    dtstart: "2026-01-01T00:00:00",
    tzid: "UTC",
    maxRuntimeMin: 30,
    enabled: true,
    checkKind: "http",
    checkConfig: { url: "http://151.101.1.1/health" },
    cooldownMin: 0,
  })
  const original = ctx.llm
  let scanning!: () => void
  const scanStarted = new Promise<void>((resolve) => (scanning = resolve))
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  ctx.llm = async (call) => {
    if (call.role === "pi_detector") {
      scanning()
      await gate
    }
    return original(call)
  }

  const pending = operatorCheck(ctx, id, false)
  pending.catch(() => {})
  await scanStarted
  updateSchedule(ctx, alice, teamWs, id, { ...scheduleSettings(rowOf(ctx, id)), name: "api health", enabled: true })
  release()

  const sessionId = rowOf(ctx, id).active_session_id
  expect(sessionId).toBeTruthy()
  await expect(pending).resolves.toMatchObject({ status: "triggered", triggeredSessionId: sessionId })
})
