import { ADMIN_PW, assert, run, USER_PW } from "./lib.mjs"
import { seedSchedule, seedSession } from "./seed.mjs"

const PLAN =
  "## Summary\nRefresh the report.\n\n## Actions\n1. Rewrite `reports/weekly.md`.\n\n## Declassified Facts\nNone.\n\n## Requested Credentials & MCP Servers\nNone.\n"

await run("r15-memdec", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const admin = (await t.api(A, "GET", "/api/snapshot")).body.me
  const bob = await t.addUser(A, "bob")
  const gid = (await t.api(A, "POST", "/api/groups", { name: "team" })).body.id
  await t.api(A, "PUT", `/api/groups/${gid}/members/${admin.id}`, { isAdmin: true })
  await t.api(A, "PUT", `/api/groups/${gid}/members/${bob}`, { isAdmin: false })
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "team", ownerKind: "group", ownerId: gid })).body.id
  t.db((db) => {
    seedSchedule(db, { id: "sc_rep", workspaceId: wid, userId: admin.id, name: "Weekly report" })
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
  })
  const B = await t.page()
  await t.login(B, "bob", USER_PW)
  const canDecide = (await t.api(B, "GET", "/api/snapshot")).body.approvals.find((a) => a.sessionId === "s_run")?.canDecide
  await B.goto(`${t.BASE}/w/${wid}/schedules`)
  const card = B.locator("#main li", { has: B.getByRole("heading", { name: /Weekly report/ }) })
  await card.getByText("Needs approval").waitFor()
  const text = await card.innerText()
  await card.getByRole("link", { name: /Open the run/ }).click()
  const note = await B.locator("section[data-pending-approval] footer").innerText()
  assert(
    canDecide || !/to decide/.test(text),
    `a member who cannot decide (canDecide=${canDecide}) is told on the schedule card to "Open the run to decide"; the run then says: "${note.split("\n")[0].trim()}". Card text:\n${text}`,
  )
})
