import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run("r9-planlost", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  t.db((db) => {
    seedSession(db, {
      id: "s_plan",
      workspaceId: wid,
      userId: me.id,
      title: "Migrate the database",
      status: "awaiting_approval",
      events: [
        ["plan", "user_msg", { text: "Migrate the database", userId: me.id, attachmentIds: [] }],
        ["plan", "tool_call", { callId: "p1", name: "submit_plan", args: {} }],
      ],
      approval: {
        kind: "plan_to_execution",
        payload: { callId: "p1", planMd: "## Plan\n1. Drop the old table.\n2. Create the new one.", credentialIds: [], mcpServerIds: [] },
      },
    })
    seedSession(db, {
      id: "s_other",
      workspaceId: wid,
      userId: me.id,
      title: "Earlier research",
      minutesAgo: 60,
      events: [["plan", "user_msg", { text: "What does the old table hold?", userId: me.id, attachmentIds: [] }]],
    })
  })
  const sidebar = A.getByRole("navigation", { name: /Sessions in/ })
  await A.goto(`${t.BASE}/w/${wid}/s/s_plan`)
  await A.getByRole("tab", { name: "Edit" }).click()
  const editor = A.getByLabel("Plan (Markdown)")
  const edited = "## Plan\n1. Back up the old table first.\n2. Drop the old table.\n3. Create the new one."
  await editor.fill(edited)
  await A.getByText("edited by you").waitFor()

  await sidebar.getByRole("link", { name: /Earlier research/ }).click()
  await A.getByText("What does the old table hold?").waitFor()
  const warned = (await A.getByRole("alertdialog").count()) > 0
  await sidebar.getByRole("link", { name: /Migrate the database/ }).click()
  await A.getByRole("button", { name: "Approve and start" }).waitFor()
  await A.getByRole("tab", { name: "Edit" }).click()
  const now = await A.getByLabel("Plan (Markdown)").inputValue()
  assert(
    warned || now === edited,
    `an approver edited the plan ("edited by you" was shown), opened another session in the sidebar to check something and came back: the edit was silently discarded with no warning, and "Approve and start" would now start the agent on the original plan (which skips the backup step). Editor now holds:\n${now}`,
  )
})
