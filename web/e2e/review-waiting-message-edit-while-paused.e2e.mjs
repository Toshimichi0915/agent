import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

const PLAN = "## Summary\nShip the fix.\n\n## Actions\n1. Edit `src/app.ts`.\n"

await run("pm-pause", async (t) => {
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
  const waitingList = A.getByRole("region", { name: "Messages waiting for the agent" })
  assert(!(await waitingList.getByRole("button", { name: /^Edit/ }).count()), "Edit should not be offered while the message box can't be used")
  const remove = waitingList.getByRole("button", { name: "Remove “Also update the docs”" })
  await remove.focus()
  await A.keyboard.press("Enter")
  await waitingList.waitFor({ state: "detached" })
  await A.waitForTimeout(300)
  const composer = A.getByLabel("Message to hortus")
  const focused = await A.evaluate(() =>
    document.activeElement === document.body || document.activeElement?.id === "main"
      ? "the page itself"
      : `${document.activeElement?.tagName} "${(document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent ?? "").trim().slice(0, 40)}"`,
  )
  assert(
    focused !== "the page itself",
    `removing a waiting message while a plan waits for approval (message box value "${await composer.inputValue()}", disabled ${await composer.isDisabled()}) lets focus fall back to the page itself, so a keyboard user starts again from the top`,
  )
})
