import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSchedule, seedSession } from "./seed.mjs"

const PLAN =
  "## Summary\nRefresh the report.\n\n## Actions\n1. Rewrite `reports/weekly.md`.\n\n## Declassified Facts\nNone.\n\n## Requested Credentials & MCP Servers\nNone.\n"

await run("r23-aplim", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  t.db((db) => {
    seedSchedule(db, { id: "sc_rep", workspaceId: wid, userId: me.id, name: "Weekly report" })
    seedSession(db, {
      id: "s_run",
      workspaceId: wid,
      userId: null,
      title: "Weekly report",
      status: "awaiting_approval",
      is_scheduled: 1,
      schedule_id: "sc_rep",
      schedule_prompt: "Refresh the weekly report.",
      events: [["plan", "tool_call", { callId: "p1", name: "submit_plan", args: { markdown: PLAN, credentials: [], mcp_servers: [] } }]],
      approval: {
        kind: "plan_to_execution",
        payload: { callId: "p1", planMd: PLAN, credentialIds: [], mcpServerIds: [], review: { warnings: [], taintedOrigin: false } },
      },
    })
    db.prepare("UPDATE schedules SET active_session_id = 's_run' WHERE id = 'sc_rep'").run()
    db.prepare("INSERT INTO usage_daily (day, bucket, tokens, usd) VALUES (?, ?, 0, 1000)").run(new Date().toISOString().slice(0, 10), `workspace:${wid}`)
  })

  await A.goto(`${t.BASE}/w/${wid}/new`)
  await A.getByText(/Today's spending limit for this workspace has been reached/).waitFor()

  await A.goto(`${t.BASE}/w/${wid}/s/s_run`)
  const approve = A.getByRole("button", { name: "Approve and start" })
  await approve.waitFor()
  const before = (await A.locator("#main").innerText()).replace(/\s+/g, " ")
  const warned = /spending limit|can't start|cannot start/i.test(before)
  if (warned || !(await approve.isEnabled())) return
  await approve.click()
  const toast = await A.getByText(/Plan approved/)
    .first()
    .innerText()
    .catch(() => "(no toast)")
  const ended = A.getByText(/This scheduled run failed/)
  await ended.waitFor({ timeout: 15000 }).catch(() => {})
  const after = (await ended.count()) ? await ended.innerText() : "(the run did not fail)"
  assert(
    warned || !(await ended.count()),
    `the workspace's daily spending limit is reached (the new-session page says so), and a scheduled run is waiting for its plan to be approved. Its page gives no hint that the run can't go on today — the "can't continue right now" notice is only shown to a session that is waiting for a message — so the approver clicks "Approve and start", is told "${toast}", and the run is failed at once: "${after}". The approved plan is lost with it (a follow-up starts from a summary, in Plan mode). The same happens while hortus is paused or the server-wide limit is reached; for an interactive session the approval toast likewise says the agent is starting when it immediately stops.`,
  )
})
