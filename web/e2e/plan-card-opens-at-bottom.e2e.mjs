import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

const PLAN = `## Summary\nClean up the build.\n\n## Actions\n${Array.from({ length: 12 }, (_, i) => `${i + 1}. Step ${i + 1}.`).join("\n")}\n`

await run("u2-plantop", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  t.db((db) =>
    seedSession(db, {
      id: "s_plan",
      workspaceId: wid,
      userId: me.id,
      title: "Plan",
      status: "awaiting_approval",
      events: [
        ["plan", "user_msg", { text: "Clean up", userId: me.id, attachmentIds: [] }],
        ["plan", "tool_call", { callId: "p1", name: "submit_plan", args: {} }],
      ],
      approval: {
        kind: "plan_to_execution",
        payload: {
          callId: "p1",
          planMd: PLAN,
          credentialIds: [],
          mcpServerIds: [],
          review: { warnings: [{ issue: "The plan deletes files the request did not mention.", quote: "Step 3." }], taintedOrigin: false },
        },
      },
    }),
  )
  await A.goto(`${t.BASE}/w/${wid}/s/s_plan`)
  await A.getByRole("button", { name: "Approve and start" }).waitFor()
  await A.waitForTimeout(500)
  const visible = await A.getByText("The plan deletes files the request did not mention.").evaluate((el) => {
    const box = el.getBoundingClientRect()
    const view = el.closest("[aria-label='Conversation']").getBoundingClientRect()
    return box.top >= view.top && box.bottom <= view.bottom
  })
  assert(
    visible,
    "a waiting plan opens scrolled to its bottom: the Approve button is in view but the card's heading and the automatic review's warning are scrolled out of sight above it",
  )
})
