import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

const PLAN = "## Summary\nShip the fix.\n\n## Actions\n1. Edit `src/app.ts`.\n"

await run("u2-rejfoc", async (t) => {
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
        ["plan", "user_msg", { text: "Fix the bug", userId: me.id, attachmentIds: [] }],
        ["plan", "tool_call", { callId: "p1", name: "submit_plan", args: {} }],
      ],
      approval: { kind: "plan_to_execution", payload: { callId: "p1", planMd: PLAN, credentialIds: [], mcpServerIds: [] } },
    }),
  )
  await A.goto(`${t.BASE}/w/${wid}/s/s_plan`)
  await A.getByRole("button", { name: "Request changes" }).focus()
  await A.keyboard.press("Enter")
  await A.getByLabel("What should change?").waitFor()
  await A.getByRole("button", { name: "Cancel" }).focus()
  await A.keyboard.press("Enter")
  await A.getByRole("button", { name: "Request changes" }).waitFor()
  const focused = await A.evaluate(() =>
    document.activeElement === document.body
      ? "the page body"
      : `${document.activeElement?.tagName} "${document.activeElement?.textContent?.trim().slice(0, 40)}"`,
  )
  assert(
    !focused.startsWith("the page body"),
    `after cancelling "Request changes" with the keyboard, focus is lost to ${focused}; a keyboard user has to tab from the top of the page again`,
  )
})
