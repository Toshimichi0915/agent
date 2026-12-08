import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run("u3-actfoc", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  const hi = ["plan", "user_msg", { text: "hi", userId: me.id, attachmentIds: [] }]
  t.db((db) => {
    seedSession(db, {
      id: "s_x",
      workspaceId: wid,
      userId: me.id,
      title: "Exec",
      mode: "execution",
      events: [hi, ["execution", "assistant_msg", { text: "Hello" }]],
    })
    seedSession(db, {
      id: "s_p",
      workspaceId: wid,
      userId: me.id,
      title: "Plan",
      status: "awaiting_approval",
      events: [hi, ["plan", "tool_call", { callId: "p1", name: "submit_plan", args: {} }]],
      approval: {
        kind: "plan_to_execution",
        payload: { callId: "p1", planMd: "## Plan\n1. Do it.", credentialIds: [], mcpServerIds: [], review: { warnings: [], taintedOrigin: false } },
      },
    })
  })
  const where = () => A.evaluate(() => (document.activeElement === document.body ? "the page body" : document.activeElement?.outerHTML.slice(0, 80)))
  const lost = []

  await A.goto(`${t.BASE}/w/${wid}/s/s_x`)
  await A.getByText("Hello").waitFor()
  await A.getByRole("button", { name: "Back to Plan mode" }).press("Enter")
  await A.getByRole("alertdialog").getByRole("button", { name: "Back to Plan mode" }).press("Enter")
  await A.getByText("Returned to Plan mode").waitFor()
  await A.waitForTimeout(500)
  if (await A.evaluate(() => document.activeElement === document.body)) lost.push(`after confirming "Back to Plan mode" focus is on ${await where()}`)

  await A.goto(`${t.BASE}/w/${wid}/s/s_p`)
  const card = A.locator("section", { has: A.getByRole("heading", { name: "Review plan" }) })
  await card.getByRole("button", { name: "Abort session" }).press("Enter")
  await A.getByRole("alertdialog").getByRole("button", { name: "Abort session" }).press("Enter")
  await A.getByText("This session was aborted by a person.").waitFor()
  await A.waitForTimeout(500)
  if (await A.evaluate(() => document.activeElement === document.body))
    lost.push(`after aborting from the plan card's "Abort session" button focus is on ${await where()}`)

  assert(!lost.length, `the button that was used disappears after the action and keyboard focus falls back to the start of the page:\n  ${lost.join("\n  ")}`)
})
