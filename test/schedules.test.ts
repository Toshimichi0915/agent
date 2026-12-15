import { rmSync, writeFileSync } from "node:fs"
import { expect, test } from "vitest"

import { getSession } from "../src/daemon/core/sessions.ts"
import type { ScheduleRow } from "../src/daemon/db/rows.ts"
import { createSchedule, deleteSchedule, firingsAfter, tickSchedules, updateSchedule, type ScheduleInput } from "../src/daemon/engine/schedules.ts"
import { client } from "./client.ts"
import { engineWorld, say, toolNames, use } from "./engine-helpers.ts"
import { envCredential, world } from "./helpers.ts"

const DAILY: ScheduleInput = {
  name: "nightly",
  prompt: "Summarise yesterday's commits.",
  mode: "plan",
  credentialIds: [],
  mcpServerIds: [],
  rrule: "FREQ=DAILY",
  dtstart: "2026-01-01T09:00:00",
  tzid: "America/New_York",
  maxRuntimeMin: 20,
  enabled: true,
}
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
  expect(getSession(ctx, active)).toMatchObject({
    is_scheduled: 1,
    schedule_id: id,
    schedule_prompt: DAILY.prompt,
    mode: "plan",
    entry_mode: "plan",
    title: "nightly",
    max_runtime_min: 20,
    initiator_user_id: null,
  })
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
  expect(getSession(ctx, active)).toMatchObject({
    status: "aborted",
    error: "schedule_deleted",
    is_scheduled: 1,
    schedule_id: null,
    schedule_prompt: DAILY.prompt,
  })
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

test("an agent can list the workspace's schedules and ask to change one, and approving changes it instead of adding another", async () => {
  const w = engineWorld()
  const { ctx, alice, teamWs } = w
  const id = createSchedule(ctx, alice, teamWs, DAILY)
  const change = {
    schedule_id: id,
    name: "nightly",
    prompt: "Summarise yesterday's commits as hortus-bot.",
    mode: "plan",
    rrule: "FREQ=WEEKLY;BYDAY=MO;BYHOUR=9;BYMINUTE=0",
    dtstart: "2026-01-05T09:00:00",
    tzid: "Asia/Tokyo",
    max_runtime_min: 45,
  }
  w.llm.script.push(
    use(["schedule_list", {}]),
    use(["request_schedule", { ...change, schedule_id: undefined }]),
    use(["request_schedule", { ...change, schedule_id: "sch_missing" }]),
    use(["request_schedule", change]),
    say("changed"),
  )
  const session = await w.start({ text: "make the nightly schedule commit as hortus-bot" })

  expect(toolNames(w.llm.calls[0]!)).toContain("schedule_list")
  const results = (await w.events(session)).filter((e) => e.kind === "tool_result") as { output: string; isError?: boolean }[]
  expect(JSON.parse(results[0]!.output)).toMatchObject([
    { id, name: "nightly", enabled: true, rrule: "FREQ=DAILY", tzid: "America/New_York", prompt: DAILY.prompt, credentials: [] },
  ])
  expect(results[1]).toMatchObject({ isError: true, output: expect.stringContaining(`already has a schedule named "nightly" (id ${id})`) })
  expect(results[2]).toMatchObject({ isError: true, output: expect.stringContaining('no schedule with the id "sch_missing"') })
  expect(JSON.parse(w.pending(session)!.payload).schedule).toMatchObject({ scheduleId: id, name: "nightly" })

  await w.decide(session, { decision: "approve" })
  expect(ctx.db.all("SELECT id, name, prompt, rrule, tzid, max_runtime_min, enabled, created_by_user_id FROM schedules")).toEqual([
    { id, name: "nightly", prompt: change.prompt, rrule: change.rrule, tzid: "Asia/Tokyo", max_runtime_min: 45, enabled: 1, created_by_user_id: alice.id },
  ])
  expect((await w.events(session)).filter((e) => e.kind === "tool_result").at(-1)).toMatchObject({
    output: expect.stringContaining('The schedule "nightly" was changed; its next run is at'),
  })
})

test("a change request keeps a switched-off schedule off, and can't be approved once the schedule is gone", async () => {
  const w = engineWorld()
  const { ctx, alice, teamWs } = w
  const id = createSchedule(ctx, alice, teamWs, { ...DAILY, enabled: false })
  const change = {
    schedule_id: id,
    name: "renamed",
    prompt: "Write the report.",
    mode: "plan",
    rrule: "FREQ=DAILY",
    dtstart: "2026-01-01T09:00:00",
    tzid: "UTC",
  }
  w.llm.script.push(use(["request_schedule", change]), say("ok"), use(["request_schedule", change]), say("ok"))
  const session = await w.start({ text: "rename it" })
  await w.decide(session, { decision: "approve" })
  expect(rowOf(ctx, id)).toMatchObject({ name: "renamed", enabled: 0 })
  expect((await w.events(session)).filter((e) => e.kind === "tool_result").at(-1)).toMatchObject({ output: expect.stringContaining("it is switched off") })

  await w.send(session, "change it again")
  ctx.db.run("DELETE FROM schedules WHERE id = ?", id)
  const approval = w.pending(session)!
  const res = await client(ctx, alice)("POST", `/api/approvals/${approval.id}/decide`, { decision: "approve" })
  expect(res.status).toBe(409)
  expect(await res.json()).toMatchObject({ error: { message: expect.stringContaining("has been deleted") } })
  expect(ctx.db.all("SELECT id FROM schedules")).toEqual([])
  expect(w.pending(session)).toBeDefined()
})

const toolResults = async (w: ReturnType<typeof engineWorld>, session: string) =>
  (await w.events(session)).filter((e) => e.kind === "tool_result") as { output: string; isError?: boolean }[]

test("a change request can't rename a schedule to the name another schedule already has", async () => {
  const w = engineWorld()
  const { ctx, alice, teamWs } = w
  const id = createSchedule(ctx, alice, teamWs, DAILY)
  createSchedule(ctx, alice, teamWs, { ...DAILY, name: "weekly", rrule: "FREQ=WEEKLY" })
  w.llm.script.push(
    use([
      "request_schedule",
      { schedule_id: id, name: "weekly", prompt: DAILY.prompt, mode: "plan", rrule: "FREQ=DAILY", dtstart: DAILY.dtstart, tzid: DAILY.tzid },
    ]),
    say("ok"),
  )
  const session = await w.start({ text: "rename nightly to weekly" })
  expect(w.pending(session)).toBeUndefined()
  expect((await toolResults(w, session))[0]).toMatchObject({ isError: true, output: expect.stringContaining('already has a schedule named "weekly"') })
})

test("a switched-off schedule whose repeat rule has ended can still be renamed through a change request", async () => {
  const w = engineWorld()
  const { ctx, alice, teamWs } = w
  const ended = { ...DAILY, rrule: "FREQ=DAILY;COUNT=1", dtstart: "2020-01-01T09:00:00", enabled: false }
  const id = createSchedule(ctx, alice, teamWs, ended)
  w.llm.script.push(
    use([
      "request_schedule",
      { schedule_id: id, name: "old nightly", prompt: ended.prompt, mode: "plan", rrule: ended.rrule, dtstart: ended.dtstart, tzid: ended.tzid },
    ]),
    say("ok"),
  )
  const session = await w.start({ text: "rename it to old nightly" })
  expect((await toolResults(w, session))[0]?.output ?? "").not.toMatch(/never run again/)
  expect(JSON.parse(w.pending(session)!.payload).schedule).toMatchObject({ scheduleId: id, name: "old nightly" })
})

test("deleting a schedule ends a pending request to change it, so the session doesn't wait for an approval nobody can give", async () => {
  const w = engineWorld()
  const { ctx, alice, teamWs } = w
  const id = createSchedule(ctx, alice, teamWs, DAILY)
  w.llm.script.push(
    use([
      "request_schedule",
      { schedule_id: id, name: "nightly", prompt: "Write the report.", mode: "plan", rrule: "FREQ=DAILY", dtstart: DAILY.dtstart, tzid: DAILY.tzid },
    ]),
    say("ok"),
  )
  const session = await w.start({ text: "change it" })
  expect(w.pending(session)).toBeDefined()
  deleteSchedule(ctx, alice, teamWs, id, false)
  expect(w.pending(session)).toBeUndefined()
})

test("a change request that leaves out the time limit keeps the schedule's current one instead of resetting it", async () => {
  const w = engineWorld()
  const { ctx, alice, teamWs } = w
  const id = createSchedule(ctx, alice, teamWs, DAILY)
  w.llm.script.push(
    use([
      "request_schedule",
      { schedule_id: id, name: "nightly", prompt: "Write the report.", mode: "plan", rrule: "FREQ=DAILY", dtstart: DAILY.dtstart, tzid: DAILY.tzid },
    ]),
    say("ok"),
  )
  const session = await w.start({ text: "only change what it does" })
  expect(JSON.parse(w.pending(session)!.payload).schedule).toMatchObject({ scheduleId: id, maxRuntimeMin: 20 })
})

test("a new schedule needs every setting, and a change request keeps the credentials it leaves out", async () => {
  const w = engineWorld()
  const { ctx, alice, team, teamWs } = w
  const token = envCredential(ctx, alice, `group:${team}`, "token")
  w.enable("credential", token)
  const id = createSchedule(ctx, alice, teamWs, { ...DAILY, mode: "execution", credentialIds: [token] })
  w.llm.script.push(
    use(["request_schedule", { name: "new", prompt: "Do it." }]),
    use(["request_schedule", { schedule_id: id, prompt: "Do it better." }]),
    say("ok"),
  )
  const session = await w.start({ text: "improve the nightly prompt" })
  expect((await toolResults(w, session))[0]).toMatchObject({
    isError: true,
    output: expect.stringContaining("A new schedule needs mode, rrule, dtstart, tzid"),
  })
  const { credentialIds, schedule } = JSON.parse(w.pending(session)!.payload)
  expect(credentialIds).toEqual([token])
  expect(schedule).toMatchObject({ scheduleId: id, name: "nightly", prompt: "Do it better.", mode: "execution", rrule: "FREQ=DAILY", maxRuntimeMin: 20 })
})

test("a change request that switches a schedule to Plan mode drops the credentials it leaves out instead of being refused", async () => {
  const w = engineWorld()
  const { ctx, alice, team, teamWs } = w
  const token = envCredential(ctx, alice, `group:${team}`, "token")
  w.enable("credential", token)
  const id = createSchedule(ctx, alice, teamWs, { ...DAILY, mode: "execution", credentialIds: [token] })
  w.llm.script.push(use(["request_schedule", { schedule_id: id, mode: "plan" }]), say("ok"))
  const session = await w.start({ text: "make the nightly schedule plan first" })
  expect((await toolResults(w, session))[0]?.output ?? "").not.toMatch(/Plan mode can't have credentials/)
  const { credentialIds, schedule } = JSON.parse(w.pending(session)!.payload)
  expect(credentialIds).toEqual([])
  expect(schedule).toMatchObject({ scheduleId: id, mode: "plan" })
})

test("a scheduled Plan run's system prompt guides submit_plan for real changes instead of telling the agent to finish the task", async () => {
  const w = engineWorld([say("Nothing to change.")])
  const { ctx, alice, teamWs } = w
  const id = createSchedule(ctx, alice, teamWs, { ...DAILY, mode: "plan" })
  const due = new Date(Date.parse(rowOf(ctx, id).next_fire_at) + 1000)
  tickSchedules(ctx, due)
  await w.idle()

  const system = w.llm.calls[0]!.system
  expect(system).toContain("Call submit_plan if the task needs real changes")
  expect(system).not.toContain("Finish the task and end with a short report.")
})
