import { expect, test } from "vitest"

import { createSchedule, tickSchedules } from "../src/daemon/engine/schedules.ts"
import type { Session, SessionDetail, Snapshot } from "../src/shared/model.ts"
import { client } from "./client.ts"
import { engineWorld, say, use } from "./engine-helpers.ts"

const OK = { exitCode: 0, signal: null, timedOut: false, output: "done", omittedBytes: 0 }
const later = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
const session = async (w: ReturnType<typeof engineWorld>, id: string) => (await w.detail(id)).session

test("a workspace admin sets a default time limit per mode; members can't, and limits must be 1 to 1440 whole minutes", async () => {
  const w = engineWorld()
  const patch = (as: typeof w.alice, body: object) => client(w.ctx, as)("PATCH", `/api/workspaces/${w.teamWs}`, body)

  expect((await patch(w.alice, { defaultPlanTimeLimitMin: 5, defaultExecutionTimeLimitMin: 90 })).status).toBe(200)
  expect((await patch(w.bob, { defaultPlanTimeLimitMin: 10 })).status).toBe(403)
  for (const bad of [0, 1441, 2.5]) expect((await patch(w.alice, { defaultExecutionTimeLimitMin: bad })).status).toBe(400)
  const snapshot = await w.api.json<Snapshot>("GET", "/api/snapshot")
  expect(snapshot.workspaces.find((x) => x.id === w.teamWs)).toMatchObject({ defaultPlanTimeLimitMin: 5, defaultExecutionTimeLimitMin: 90 })
  expect(snapshot.limits).toMatchObject({ defaultPlanTimeLimitMin: 60, defaultExecutionTimeLimitMin: 120 })

  expect((await patch(w.alice, { defaultPlanTimeLimitMin: null })).status).toBe(200)
  expect(
    w.ctx.db.get("SELECT default_plan_time_limit_min AS plan, default_execution_time_limit_min AS execution FROM workspaces WHERE id = ?", w.teamWs),
  ).toEqual({
    plan: null,
    execution: 90,
  })
})

test("a session's time limit is its own if set, otherwise the workspace's default for its mode, otherwise the system's", async () => {
  const w = engineWorld([say("hi")])
  const id = await w.start({ text: "hello" })
  expect(await session(w, id)).toMatchObject({ mode: "plan", ownTimeLimitMin: null, timeLimitMin: 60, runStarted: null })

  await w.api.json("PATCH", `/api/workspaces/${w.teamWs}`, { defaultPlanTimeLimitMin: 7 })
  expect((await session(w, id)).timeLimitMin).toBe(7)

  await w.api.json("PUT", `/api/sessions/${id}/time-limit`, { minutes: 45 })
  expect(await session(w, id)).toMatchObject({ ownTimeLimitMin: 45, timeLimitMin: 45 })
  await w.api.json("PUT", `/api/sessions/${id}/time-limit`, { minutes: null })
  expect(await session(w, id)).toMatchObject({ ownTimeLimitMin: null, timeLimitMin: 7 })
  expect((await w.api("PUT", `/api/sessions/${id}/time-limit`, { minutes: 0 })).status).toBe(400)
})

test("giving a session more time while the agent works lets the current run go past the old limit", async () => {
  let seen: Session | undefined
  const slow = async () => {
    const id = w.ctx.db.get<{ id: string }>("SELECT id FROM sessions")!.id
    seen = await session(w, id)
    await w.api.json("PUT", `/api/sessions/${id}/time-limit`, { minutes: 1 })
    await later(300)
    return OK
  }
  const w = engineWorld([use(["Bash", { command: "npm test" }]), say("all green")], { bash: slow })
  w.ctx.config.limits.default_execution_timeout_min = 0.002
  const id = await w.start({ text: "run the tests", entryMode: "direct_execution" })

  expect(seen?.runStarted).toEqual(expect.any(String))
  const events = await w.events(id)
  expect(events.filter((e) => e.kind === "system_notice")).toEqual([])
  expect(events.filter((e) => e.kind === "tool_result").map((e) => e.output)).toEqual(["done\n[exit code 0]"])
  expect(await session(w, id)).toMatchObject({ status: "waiting", runStarted: null })
})

test("changing the workspace's default while the agent works applies to the current run", async () => {
  const slow = async () => {
    await w.api.json("PATCH", `/api/workspaces/${w.teamWs}`, { defaultExecutionTimeLimitMin: 1 })
    await later(300)
    return OK
  }
  const w = engineWorld([use(["Bash", { command: "npm test" }]), say("all green")], { bash: slow })
  w.ctx.config.limits.default_execution_timeout_min = 0.002
  const id = await w.start({ text: "run the tests", entryMode: "direct_execution" })

  expect((await w.events(id)).filter((e) => e.kind === "system_notice")).toEqual([])
  expect(w.row(id)).toMatchObject({ status: "waiting", error: null })
})

test("a scheduled run keeps its schedule's time limit, and an ended session's can't be changed", async () => {
  const w = engineWorld([say("Report written.")])
  createSchedule(w.ctx, w.alice, w.teamWs, {
    name: "nightly",
    prompt: "Write the report.",
    mode: "execution",
    credentialIds: [],
    mcpServerIds: [],
    rrule: "FREQ=DAILY",
    dtstart: "2020-01-01T03:00:00",
    tzid: "UTC",
    maxRuntimeMin: 20,
    enabled: true,
  })
  tickSchedules(w.ctx, new Date(Date.now() + 86_400_000))
  await w.idle()
  const run = w.ctx.db.get<{ id: string }>("SELECT id FROM sessions WHERE is_scheduled = 1")!
  expect((await w.api.json<SessionDetail>("GET", `/api/sessions/${run.id}`)).session).toMatchObject({ timeLimitMin: 20, activeRuntimeS: expect.any(Number) })
  expect((await w.api("PUT", `/api/sessions/${run.id}/time-limit`, { minutes: 60 })).status).toBe(409)
})
