import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run("u3-stale", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  const day = (n) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10)
  const upcoming = [-3, -2, -1].map((n) => `${day(n)}T02:00:00.000Z`)
  const schedule = {
    name: "Nightly",
    prompt: "Write the nightly report.",
    mode: "plan",
    rrule: "FREQ=DAILY;BYHOUR=2;BYMINUTE=0",
    dtstart: `${day(-3)}T02:00:00`,
    tzid: "UTC",
    maxRuntimeMin: 20,
    fromMode: "plan",
    upcoming,
  }
  t.db((db) =>
    seedSession(db, {
      id: "s_sched",
      workspaceId: wid,
      userId: me.id,
      title: "Set up a report",
      status: "awaiting_approval",
      minutesAgo: 3 * 24 * 60,
      events: [
        ["plan", "user_msg", { text: "Set up a nightly report", userId: me.id, attachmentIds: [] }],
        ["plan", "tool_call", { callId: "r1", name: "request_schedule", args: { name: "Nightly" } }],
      ],
      approval: {
        kind: "schedule_register",
        payload: { callId: "r1", credentialIds: [], mcpServerIds: [], schedule, review: { warnings: [], taintedOrigin: false } },
      },
    }),
  )
  await A.goto(`${t.BASE}/w/${wid}/s/s_sched`)
  const card = A.locator("section", { has: A.getByRole("heading", { name: "Schedule request" }) })
  await card.getByRole("button", { name: "Approve schedule" }).waitFor()
  const shown = await card.locator("dt", { hasText: "Next runs" }).locator("xpath=following-sibling::dd[1]").innerText()
  const past = await A.evaluate(
    (list) =>
      list.map((iso) =>
        new Date(iso).toLocaleString(undefined, { weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "UTC" }),
      ),
    upcoming,
  )
  assert(
    !past.some((p) => shown.includes(p)),
    `a schedule request that waited three days still lists the run times worked out when the agent asked, all of which are now in the past: "Next runs: ${shown}". The approver is told the schedule runs at times that have already gone by`,
  )
})
