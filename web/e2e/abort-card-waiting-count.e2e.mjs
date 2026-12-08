import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

const PLAN = "## Summary\nShip the fix.\n\n## Actions\n1. Edit `src/app.ts`.\n"

await run("pm-abort", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  t.db((db) => {
    seedSession(db, {
      id: "s_plan",
      workspaceId: wid,
      userId: me.id,
      title: "Plan",
      status: "awaiting_approval",
      events: [
        ["plan", "user_msg", { text: "Fix the bug", userId: me.id, attachmentIds: [] }],
        ["plan", "tool_call", { callId: "p1", name: "submit_plan", args: {} }],
      ],
      approval: { kind: "plan_to_execution", payload: { callId: "p1", planMd: PLAN, credentialIds: [], mcpServerIds: [] } },
    })
    db.prepare("INSERT INTO pending_messages (id, session_id, user_id, text, created) VALUES ('pm_me', 's_plan', ?, 'Also update the docs', ?)").run(
      me.id,
      new Date().toISOString(),
    )
  })
  await A.goto(`${t.BASE}/w/${wid}/s/s_plan`)
  await A.getByRole("region", { name: "Messages waiting for the agent" }).getByText("Also update the docs").waitFor()
  await A.getByRole("button", { name: "Abort session", exact: true }).click()
  const dialog = A.getByRole("alertdialog")
  await dialog.waitFor()
  const text = await dialog.innerText()
  assert(
    /1 message/.test(text),
    `the Abort button on the plan card should warn that the waiting message shown above the message box will be discarded, like the session menu does; the dialog says: ${JSON.stringify(text)}`,
  )
})
