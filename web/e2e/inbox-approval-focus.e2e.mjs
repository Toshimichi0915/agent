import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run("r8-inboxfocus", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  t.db((db) =>
    seedSession(db, {
      id: "s_plan",
      workspaceId: wid,
      userId: me.id,
      title: "Fix the login bug",
      status: "awaiting_approval",
      events: [
        ["plan", "user_msg", { text: "Fix the bug", userId: me.id, attachmentIds: [] }],
        ["plan", "tool_call", { callId: "p1", name: "submit_plan", args: {} }],
      ],
      approval: { kind: "plan_to_execution", payload: { callId: "p1", planMd: "## Plan\n1. Do it.", credentialIds: [], mcpServerIds: [] } },
    }),
  )
  const focus = () =>
    A.evaluate(() => {
      const el = document.activeElement
      if (!el || el === document.body) return "body"
      if (el.hasAttribute("data-pending-approval")) return "card"
      return el.id ? `#${el.id}` : `${el.tagName.toLowerCase()} ${el.textContent?.trim().slice(0, 30)}`
    })

  await A.goto(`${t.BASE}/w/${wid}/s/s_plan`)
  await A.getByRole("button", { name: "Approve and start" }).waitFor()
  await A.waitForTimeout(400)
  assert((await focus()) === "card", `control: opening the session directly focuses the waiting request, got ${await focus()}`)

  await A.goto(`${t.BASE}/inbox`)
  await A.locator("#main")
    .getByRole("link", { name: /Fix the login bug/ })
    .focus()
  await A.keyboard.press("Enter")
  await A.getByRole("button", { name: "Approve and start" }).waitFor()
  await A.waitForTimeout(400)
  assert(
    (await focus()) === "card",
    `following an Inbox "Waiting for a decision" link with the keyboard should land on the request, as opening the session directly does; the focus net moved focus to the page first, so the card never got it. Focus is on ${await focus()}`,
  )
})
