import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run(
  "schchange",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
    const current = {
      name: "Nightly",
      prompt: "Write the nightly report.",
      mode: "plan",
      rrule: "FREQ=DAILY;BYHOUR=2;BYMINUTE=0",
      dtstart: "2026-12-04T02:00:00",
      tzid: "UTC",
      maxRuntimeMin: 20,
      credentialIds: [],
      mcpServerIds: [],
      enabled: true,
    }
    const sid = (await t.api(A, "POST", `/api/workspaces/${wid}/schedules`, current)).body.id
    const schedule = { ...current, prompt: "Write the nightly report as hortus-bot.", maxRuntimeMin: 45, fromMode: "plan", upcoming: [], scheduleId: sid }
    delete schedule.credentialIds
    delete schedule.mcpServerIds
    delete schedule.enabled
    t.db((db) =>
      seedSession(db, {
        id: "s_change",
        workspaceId: wid,
        userId: me.id,
        title: "Change the report",
        status: "awaiting_approval",
        events: [
          ["plan", "user_msg", { text: "Commit as hortus-bot", userId: me.id, attachmentIds: [] }],
          ["plan", "tool_call", { callId: "r1", name: "request_schedule", args: { name: "Nightly", schedule_id: sid } }],
        ],
        approval: {
          kind: "schedule_register",
          payload: { callId: "r1", credentialIds: [], mcpServerIds: [], schedule, review: { warnings: [], taintedOrigin: false } },
        },
      }),
    )
    await A.goto(`${t.BASE}/w/${wid}/s/s_change`)
    const card = A.locator("section", { has: A.getByRole("heading", { name: "Schedule change request" }) })
    const approve = card.getByRole("button", { name: "Approve change" })
    await approve.waitFor()
    const text = await card.innerText()
    assert(text.includes("This changes the existing schedule “Nightly”"), `the card should say which schedule it changes:\n${text}`)
    assert(
      text.includes("Currently: 20 minutes per run") && !text.includes("Currently: Nightly"),
      `the card should show the current value only where it changes:\n${text}`,
    )
    await card.getByText("What each run is told today").click()
    assert(await card.getByText("Write the nightly report.", { exact: true }).isVisible(), "the current prompt should be shown on request")

    await approve.click()
    await A.getByRole("heading", { name: "Schedule change request" }).waitFor()
    await card.getByText("Approved", { exact: false }).first().waitFor()
    const schedules = (await t.api(A, "GET", "/api/snapshot")).body.schedules
    assert(
      schedules.length === 1 && schedules[0].id === sid && schedules[0].maxRuntimeMin === 45 && schedules[0].prompt === schedule.prompt,
      `approving should change the schedule in place: ${JSON.stringify(schedules)}`,
    )
  },
  { model: true },
)
