import { rmSync, writeFileSync } from "node:fs"
import { expect, test } from "vitest"
import { getSession } from "../src/daemon/core/sessions.ts"
import { createSchedule, deleteSchedule, firingsAfter, tickSchedules, updateSchedule, type ScheduleInput } from "../src/daemon/engine/schedules.ts"
import type { ScheduleRow } from "../src/daemon/db/rows.ts"
import { engineWorld, say } from "./engine-helpers.ts"
import { envCredential, world } from "./helpers.ts"

const DAILY: ScheduleInput = { name: "nightly", prompt: "Summarise yesterday's commits.", mode: "plan", credentialIds: [], mcpServerIds: [], rrule: "FREQ=DAILY", dtstart: "2026-01-01T09:00:00", tzid: "America/New_York", maxRuntimeMin: 20, enabled: true }
const rowOf = (ctx: ReturnType<typeof world>["ctx"], id: string) => ctx.db.get<ScheduleRow>("SELECT * FROM schedules WHERE id = ?", id)!

test("firing times follow the schedule's own time zone across daylight-saving changes", () => {
  const firings = firingsAfter(DAILY, new Date("2026-03-07T00:00:00Z"), 3).map((d) => d.toISOString())
  expect(firings).toEqual(["2026-03-07T14:00:00.000Z", "2026-03-08T13:00:00.000Z", "2026-03-09T13:00:00.000Z"])
  expect(firingsAfter({ ...DAILY, rrule: "FREQ=DAILY;COUNT=2" }, new Date("2027-01-01T00:00:00Z"), 3)).toEqual([])
})

test("only a Workspace Admin can create schedules, and the rule must be valid and not too frequent", () => {
  const { ctx, alice, bob, carol, teamWs } = world()
  expect(() => createSchedule(ctx, bob, teamWs, DAILY)).toThrow(/Only a Workspace Admin/)
  expect(() => createSchedule(ctx, carol, teamWs, DAILY)).toThrow(/not found/)
  const refused: [Partial<ScheduleInput>, RegExp][] = [
    [{ rrule: "FREQ=MINUTELY;INTERVAL=4" }, /at most once every 5 minutes/],
    [{ rrule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0,3" }, /at most once every 5 minutes/],
    [{ rrule: "FREQ=SECONDLY;INTERVAL=600" }, /every second/],
    [{ rrule: "FREQ=SOMETIMES" }, /can't be used/],
    [{ tzid: "Mars/Olympus" }, /can't be used/],
    [{ dtstart: "tomorrow" }, /local date and time/],
    [{ dtstart: "2026-01-05T09:00:00+09:00" }, /local date and time/],
    [{ dtstart: "2026-01-05T09:00:00Z" }, /local date and time/],
    [{ rrule: "FREQ=DAILY;COUNT=1", dtstart: "2020-01-01T00:00:00" }, /never run again/],
    [{ prompt: "  \n " }, /what the scheduled run should do/],
    [{ prompt: "x".repeat(33 * 1024) }, /32 KB/],
    [{ name: " " }, /name/],
  ]
  for (const [change, message] of refused) expect(() => createSchedule(ctx, alice, teamWs, { ...DAILY, ...change })).toThrow(message)
  const id = createSchedule(ctx, alice, teamWs, { ...DAILY, rrule: "RRULE:FREQ=MINUTELY;INTERVAL=5" })
  expect(rowOf(ctx, id)).toMatchObject({ name: "nightly", rrule: "FREQ=MINUTELY;INTERVAL=5", created_by_user_id: alice.id, enabled: 1 })
  expect(Date.parse(rowOf(ctx, id).next_fire_at)).toBeGreaterThan(Date.now())
})

test("credentials are only allowed on Execution schedules and must be usable together in the workspace", () => {
  const w = engineWorld()
  const { ctx, alice, team, teamWs } = w
  const one = envCredential(ctx, alice, `group:${team}`, "one")
  const two = envCredential(ctx, alice, `group:${team}`, "two")
  expect(() => createSchedule(ctx, alice, teamWs, { ...DAILY, mode: "execution", credentialIds: [one] })).toThrow(/no longer available/)
  w.enable("credential", one)
  w.enable("credential", two)
  expect(() => createSchedule(ctx, alice, teamWs, { ...DAILY, credentialIds: [one] })).toThrow(/Plan mode can't have credentials/)
  expect(() => createSchedule(ctx, alice, teamWs, { ...DAILY, mode: "execution", credentialIds: [one, two] })).toThrow(/both set TOKEN/)
  const id = createSchedule(ctx, alice, teamWs, { ...DAILY, mode: "execution", credentialIds: [one] })
  expect(() => updateSchedule(ctx, alice, teamWs, id, { ...DAILY, mode: "plan", credentialIds: [one] })).toThrow(/Plan mode/)
  updateSchedule(ctx, alice, teamWs, id, { ...DAILY, name: "renamed", mode: "execution", credentialIds: [two], enabled: false })
  expect(rowOf(ctx, id)).toMatchObject({ name: "renamed", credential_ids: JSON.stringify([two]), enabled: 0 })
})

test("a due schedule starts an unattended session seeded with its prompt and runs it to completion", async () => {
  const w = engineWorld([say("Report written.")])
  const { ctx, alice, teamWs } = w
  const id = createSchedule(ctx, alice, teamWs, DAILY)
  tickSchedules(ctx)
  expect(ctx.db.all("SELECT 1 FROM sessions")).toEqual([])

  const due = new Date(Date.parse(rowOf(ctx, id).next_fire_at) + 1000)
  tickSchedules(ctx, due)
  const active = rowOf(ctx, id).active_session_id!
  expect(getSession(ctx, active)).toMatchObject({ is_scheduled: 1, schedule_id: id, schedule_prompt: DAILY.prompt, mode: "plan", entry_mode: "plan", title: "nightly", max_runtime_min: 20, initiator_user_id: null })
  expect(Date.parse(rowOf(ctx, id).next_fire_at)).toBeGreaterThan(due.getTime())
  await w.idle()
  expect(getSession(ctx, active)).toMatchObject({ status: "done" })
  expect(rowOf(ctx, id)).toMatchObject({ active_session_id: null, last_fire_at: due.toISOString() })
  expect(JSON.stringify(w.llm.calls[0]!.messages[0])).toContain("Summarise yesterday's commits.")
})

test("a run is skipped while the previous one is still going, while hortus is paused, or when nobody is left to answer for it", () => {
  const { ctx, root, alice, teamWs } = world()
  const id = createSchedule(ctx, alice, teamWs, DAILY)
  const later = (days: number) => new Date(Date.parse(rowOf(ctx, id).next_fire_at) + days * 86_400_000)
  const sessions = () => ctx.db.all("SELECT id FROM sessions").length

  writeFileSync(ctx.paths.paused, "")
  tickSchedules(ctx, later(0))
  expect(sessions()).toBe(0)
  ctx.db.run("UPDATE workspaces SET config_invalid = 1 WHERE id = ?", teamWs)
  ctx.runtime.dispatch = () => {}
  tickSchedules(ctx, later(0))
  expect(sessions()).toBe(0)

  rmSync(ctx.paths.paused)
  tickSchedules(ctx, later(0))
  expect(sessions()).toBe(0)
  ctx.db.run("UPDATE workspaces SET config_invalid = 0 WHERE id = ?", teamWs)
  tickSchedules(ctx, later(0))
  expect(sessions()).toBe(1)
  tickSchedules(ctx, later(0))
  expect(sessions()).toBe(1)
  expect(rowOf(ctx, id).last_skip_reason).toBe("the previous run is still going")
  ctx.db.run("UPDATE sessions SET status = 'awaiting_approval'")
  tickSchedules(ctx, later(0))
  expect(rowOf(ctx, id).last_skip_reason).toBe("the previous run is waiting for a decision")

  ctx.db.run("UPDATE users SET disabled = 1 WHERE id IN (?, ?)", alice.id, root.id)
  ctx.db.run("UPDATE sessions SET status = 'done'")
  tickSchedules(ctx, later(0))
  expect(sessions()).toBe(1)
})

test("a schedule that has no occurrences left switches itself off after its last run", () => {
  const { ctx, alice, teamWs } = world()
  const soon = new Date(Date.now() + 3600_000).toISOString().slice(0, 19)
  const id = createSchedule(ctx, alice, teamWs, { ...DAILY, rrule: "FREQ=DAILY;COUNT=1", dtstart: soon, tzid: "UTC" })
  tickSchedules(ctx, new Date(Date.now() + 2 * 3600_000))
  expect(rowOf(ctx, id)).toMatchObject({ enabled: 0 })
  expect(rowOf(ctx, id).active_session_id).not.toBeNull()
})

test("deleting a schedule with a run in progress needs an explicit abort, and keeps the run's history", () => {
  const { ctx, alice, bob, teamWs } = world()
  const id = createSchedule(ctx, alice, teamWs, DAILY)
  tickSchedules(ctx, new Date(Date.parse(rowOf(ctx, id).next_fire_at)))
  const active = rowOf(ctx, id).active_session_id!
  expect(() => deleteSchedule(ctx, bob, teamWs, id, true)).toThrow(/Only a Workspace Admin/)
  expect(() => deleteSchedule(ctx, alice, teamWs, id, false)).toThrow(expect.objectContaining({ status: 409, code: "schedule_running" }))
  deleteSchedule(ctx, alice, teamWs, id, true)
  expect(ctx.db.all("SELECT 1 FROM schedules")).toEqual([])
  expect(getSession(ctx, active)).toMatchObject({ status: "aborted", error: "schedule_deleted", is_scheduled: 1, schedule_id: null, schedule_prompt: DAILY.prompt })
})

test("a run the repeat rule puts too close to the one before it is skipped with that reason", () => {
  const { ctx, alice, teamWs } = world()
  ctx.runtime.dispatch = () => {}
  const id = createSchedule(ctx, alice, teamWs, { ...DAILY, rrule: "FREQ=MINUTELY;INTERVAL=5", tzid: "UTC" })
  ctx.config.limits.min_schedule_interval_min = 10
  tickSchedules(ctx, new Date(Date.parse(rowOf(ctx, id).next_fire_at) + 1000))
  expect(rowOf(ctx, id).last_skip_reason).toBe("the repeat rule puts it less than 10 minutes after the run before it")
  expect(ctx.db.all("SELECT id FROM sessions WHERE schedule_id = ?", id)).toEqual([])
})

test("a repeat rule that takes too long to work out is cut short instead of holding everything up", () => {
  const sparse = { ...DAILY, rrule: "FREQ=HOURLY;BYWEEKNO=53;BYDAY=MO;BYMONTHDAY=28;BYHOUR=0", tzid: "UTC" }
  const started = Date.now()
  expect(firingsAfter(sparse, new Date(), 2000).length).toBeLessThan(2000)
  expect(Date.now() - started).toBeLessThan(1000)
})
