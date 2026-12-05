import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSchedule, seedSession } from "./seed.mjs"

const PLAN =
  "## Summary\nRefresh the report.\n\n## Actions\n1. Rewrite `reports/weekly.md`.\n\n## Declassified Facts\nNone.\n\n## Requested Credentials & MCP Servers\nNone.\n"

await run("r14-schappr", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  t.db((db) => {
    seedSchedule(db, {
      id: "sc_rep",
      workspaceId: wid,
      userId: me.id,
      name: "Weekly report",
      active_session_id: null,
      last_fire_at: new Date(Date.now() - 26 * 3600_000).toISOString(),
      last_skip_at: new Date(Date.now() - 2 * 3600_000).toISOString(),
      last_skip_reason: "the previous run is still going",
    })
    seedSession(db, {
      id: "s_run",
      workspaceId: wid,
      userId: null,
      title: "Weekly report",
      status: "awaiting_approval",
      is_scheduled: 1,
      schedule_id: "sc_rep",
      schedule_prompt: "Refresh the weekly report.",
      minutesAgo: 26 * 60,
      events: [["plan", "tool_call", { callId: "p1", name: "submit_plan", args: { markdown: PLAN, credentials: [], mcp_servers: [] } }]],
      approval: {
        kind: "plan_to_execution",
        payload: { callId: "p1", planMd: PLAN, credentialIds: [], mcpServerIds: [], review: { warnings: [], taintedOrigin: false } },
      },
    })
    db.prepare("UPDATE schedules SET active_session_id = 's_run' WHERE id = 'sc_rep'").run()
  })
  await A.goto(`${t.BASE}/w/${wid}/schedules`)
  const card = A.locator("#main li", { has: A.getByRole("heading", { name: /Weekly report/ }) })
  await card.getByText("Skipped", { exact: false }).waitFor()
  const text = await card.innerText()
  assert(
    /approv|decision/i.test(text),
    `a Plan-mode scheduled run that is waiting for someone to approve its plan is shown on the schedule card only as "Running now · Open the run in progress", and the next run was "Skipped …: the previous run is still going"; nothing says the schedule is stuck until a person approves or rejects the plan. Card text:\n${text}`,
  )
})
