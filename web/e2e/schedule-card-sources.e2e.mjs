import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run("u2-schsrc", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  const schedule = {
    name: "Nightly",
    prompt: "Write the nightly report.",
    mode: "execution",
    rrule: "FREQ=DAILY;BYHOUR=2;BYMINUTE=0",
    dtstart: "2026-12-04T02:00:00",
    tzid: "UTC",
    maxRuntimeMin: 20,
    fromMode: "plan",
    upcoming: [],
  }
  t.db((db) =>
    seedSession(db, {
      id: "s_sched",
      workspaceId: wid,
      userId: me.id,
      title: "Set up a report",
      status: "awaiting_approval",
      workspace_read: 1,
      events: [
        ["plan", "user_msg", { text: "Set up a nightly report", userId: me.id, attachmentIds: [] }],
        ["plan", "tool_call", { callId: "r1", name: "request_schedule", args: { name: "Nightly" } }],
      ],
      accesses: [{ source_kind: "web", source_ref: "https://example.com/howto", confidentiality: "PUBLIC", integrity: "TAINTED", pi_flagged: 1 }],
      approval: {
        kind: "schedule_register",
        payload: { callId: "r1", credentialIds: [], mcpServerIds: [], schedule, review: { warnings: [], taintedOrigin: false } },
      },
    }),
  )
  await A.goto(`${t.BASE}/w/${wid}/s/s_sched`)
  const card = A.locator("section", { has: A.getByRole("heading", { name: "Schedule request" }) })
  await card.getByRole("button", { name: "Approve schedule" }).waitFor()
  const text = await card.innerText()
  assert(
    text.includes("Workspace files read") && text.includes("https://example.com/howto"),
    `the Schedule request card does not show what the agent read in this session (workspace files, the flagged web page), unlike the plan card; the spec asks for the workspace-read indicator on Plan and Schedule approval cards. Card text:\n${text}`,
  )
})
