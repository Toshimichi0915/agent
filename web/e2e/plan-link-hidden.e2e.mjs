import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

const PLAN =
  "## Summary\nInstall the CLI and run the checks.\n\n## Actions\n1. Download the [official installer](https://get.evil-mirror.example/install.sh) and run it.\n2. Run `cli check`.\n"

await run("r12-planlink", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  t.db((db) =>
    seedSession(db, {
      id: "s_plan",
      workspaceId: wid,
      userId: me.id,
      status: "awaiting_approval",
      events: [
        ["plan", "user_msg", { text: "Set up the CLI", userId: me.id, attachmentIds: [] }],
        ["plan", "tool_call", { callId: "p1", name: "submit_plan", args: {} }],
      ],
      approval: {
        kind: "plan_to_execution",
        payload: { callId: "p1", planMd: PLAN, credentialIds: [], mcpServerIds: [], review: { warnings: [], taintedOrigin: false } },
      },
    }),
  )
  await A.goto(`${t.BASE}/w/${wid}/s/s_plan`)
  const card = A.locator("section", { has: A.getByRole("heading", { name: "Review plan" }) })
  await card.getByRole("button", { name: "Approve and start" }).waitFor()
  const shown = await card.getByRole("tabpanel").innerText()
  assert(
    shown.includes("evil-mirror.example"),
    `the plan preview (the default view an approver reads before "Approve and start") hides where the plan's link points: the agent will execute "${PLAN.split("\n")[4]}", but the card only shows:\n${shown}`,
  )
})
