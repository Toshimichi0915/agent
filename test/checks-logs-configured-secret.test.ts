import { expect, test, vi } from "vitest"

import type { Ctx } from "../src/daemon/context.ts"
import type { ScheduleRow } from "../src/daemon/db/rows.ts"
import { createSchedule, tickSchedules, type ScheduleInput } from "../src/daemon/engine/schedules.ts"
import { engineWorld, say, serve, use } from "./engine-helpers.ts"
import { envCredential } from "./helpers.ts"

const BASE: ScheduleInput = {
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
  cooldownMin: 0,
}

const rowOf = (ctx: Ctx, id: string) => ctx.db.get<ScheduleRow>("SELECT * FROM schedules WHERE id = ?", id)!

test("schedule_logs hides a secret of a credential configured on the workspace's check schedules even when no check sandbox is running", async () => {
  const w = engineWorld()
  const { ctx, alice, bob, teamWs } = w
  const credential = envCredential(ctx, alice, `group:${w.team}`, "deploy")
  w.enable("credential", credential)
  const secret = "deploy-TOKEN-secret-value"
  await serve(ctx, (_req, res) => res.writeHead(500, { "content-type": "text/plain" }).end(`debug: token=${secret}`))
  createSchedule(ctx, alice, teamWs, {
    ...BASE,
    name: "deploy check",
    checkKind: "command",
    checkCommand: "./check-deploy.sh",
    checkCredentialIds: [credential],
    checkConfig: null,
    rrule: "FREQ=DAILY",
  })
  const id = createSchedule(ctx, alice, teamWs, BASE)
  tickSchedules(ctx, new Date(rowOf(ctx, id).next_fire_at))
  await vi.waitFor(() => expect(ctx.runtime.scheduleChecks.size).toBe(0))
  expect(ctx.runtime.checkVms.size).toBe(0)

  w.llm.script.push(use(["schedule_logs", { schedule: "health" }]), say("Read it."))
  const session = await w.start({ text: "how is the health check doing?" }, bob)

  const [logs] = (await w.events(session)).filter((e) => e.kind === "tool_result") as { output: string }[]
  expect(logs!.output).toContain("HTTP 500")
  expect(logs!.output).not.toContain(secret)
})
