import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run("ss-drafts", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  const original = (id) => `## Plan for ${id}\n1. Do it.`
  const payload = (id) => ({ callId: "p1", planMd: original(id), credentialIds: [], mcpServerIds: [] })
  t.db((db) => {
    for (const id of ["s_a", "s_b", "s_c"]) {
      seedSession(db, {
        id,
        workspaceId: wid,
        userId: me.id,
        status: "awaiting_approval",
        events: [
          ["plan", "user_msg", { text: `Task ${id}`, userId: me.id, attachmentIds: [] }],
          ["plan", "tool_call", { callId: "p1", name: "submit_plan", args: {} }],
        ],
        approval: { kind: "plan_to_execution", payload: payload(id) },
      })
    }
    for (const id of ["s_w1", "s_w2"])
      seedSession(db, { id, workspaceId: wid, userId: me.id, events: [["plan", "user_msg", { text: `Task ${id}`, userId: me.id, attachmentIds: [] }]] })
  })
  let pokes = 0
  const change = async (sql, ...args) => {
    t.db((db) => db.prepare(sql).run(...args))
    await t.api(A, "PATCH", "/api/sessions/s_w2", { title: `s_w2 ${++pokes}` })
  }
  const setStatus = (id, status) =>
    change(
      "UPDATE approvals SET status = ?, decided_by_user_id = ?, decided_at = ? WHERE id = ?",
      status,
      status === "pending" ? null : me.id,
      status === "pending" ? null : new Date().toISOString(),
      `a_${id}`,
    )
  const sidebar = A.getByRole("navigation", { name: /Sessions in/ })
  const open = async (id) => {
    await sidebar.getByRole("link", { name: new RegExp(id) }).click()
    await A.getByText(`Task ${id}`).first().waitFor()
  }
  const editor = A.getByLabel("Plan (Markdown)")
  const plan = async () => {
    await A.getByRole("tab", { name: "Edit" }).click()
    return editor.inputValue()
  }
  const edit = async (text) => {
    await A.getByRole("tab", { name: "Edit" }).click()
    await editor.fill(text)
    await A.getByText("edited by you").waitFor()
  }
  const fresh = async (id, why) => {
    await A.locator("[data-pending-approval]").waitFor()
    assert((await plan()) === original(id) && (await A.getByText("edited by you").count()) === 0, `${why}, got:\n${await plan()}`)
  }
  const answer = (route) =>
    route.request().method() === "POST" ? route.fulfill({ status: 200, contentType: "application/json", body: "{}" }) : route.continue()
  const refuse = (route) =>
    route.request().method() === "POST"
      ? route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ error: { code: "internal_error", message: "Something broke." } }),
        })
      : route.continue()

  await A.goto(`${t.BASE}/w/${wid}/s/s_a`)
  await edit("## Plan\n1. Back up first.")
  await open("s_b")
  await fresh("s_b", "another session's plan should not show the draft")
  await A.getByRole("link", { name: /Inbox/ }).click()
  await A.locator("#main").getByRole("link", { name: /s_a/ }).click()
  assert((await plan()) === "## Plan\n1. Back up first.", `the edited plan should survive opening another session and the Inbox, got:\n${await plan()}`)
  await A.getByText("edited by you").waitFor()

  await setStatus("s_a", "rejected")
  await A.getByText(/Review plan\s*· Rejected by admin/).waitFor()
  await setStatus("s_a", "pending")
  await fresh("s_a", "a plan decided elsewhere should drop its draft")

  await A.route("**/api/approvals/*/decide", answer)
  await edit("## Plan\n1. Approve this instead.")
  await A.getByRole("button", { name: "Approve and start" }).click()
  await setStatus("s_a", "approved")
  await A.getByText(/Review plan\s*· Approved by admin/).waitFor()
  await setStatus("s_a", "pending")
  await fresh("s_a", "an approved plan should drop its draft")

  await open("s_b")
  await edit("## Plan\n1. Not like this.")
  await A.getByRole("button", { name: "Request changes" }).click()
  await A.getByLabel("What should change?").fill("Smaller steps.")
  await A.getByRole("button", { name: "Send back to the agent" }).click()
  await setStatus("s_b", "rejected")
  await A.getByText(/Review plan\s*· Rejected by admin/).waitFor()
  await setStatus("s_b", "pending")
  await fresh("s_b", "a plan sent back should drop its draft")
  await A.unroute("**/api/approvals/*/decide", answer)

  await open("s_c")
  await edit("## Plan\n1. Old draft.")
  await A.getByRole("link", { name: /Inbox/ }).click()
  await A.locator("#main").getByRole("link", { name: /s_c/ }).waitFor()
  t.db((db) => db.prepare("UPDATE approvals SET status = 'voided' WHERE id = 'a_s_c'").run())
  await change(
    "INSERT INTO approvals (id, session_id, requested_by_user_id, status, created, kind, payload) VALUES ('a_s_c2', 's_c', ?, 'pending', ?, 'plan_to_execution', ?)",
    me.id,
    new Date().toISOString(),
    JSON.stringify({ ...payload("s_c"), planMd: "## New plan\n1. Different." }),
  )
  await open("s_c")
  await A.locator("[data-pending-approval]").waitFor()
  assert(
    (await plan()) === "## New plan\n1. Different." && (await A.getByText("edited by you").count()) === 0,
    `a new plan should never show an old plan's draft, got:\n${await plan()}`,
  )

  const composer = A.getByLabel("Message to hortus")
  await open("s_w1")
  await composer.fill("draft one")
  await open("s_w2")
  assert((await composer.inputValue()) === "", `a composer draft should not leak into another session, got "${await composer.inputValue()}"`)
  await composer.fill("draft two")
  await open("s_w1")
  assert((await composer.inputValue()) === "draft one", `a composer draft should survive switching sessions, got "${await composer.inputValue()}"`)

  await A.route("**/api/sessions/*/messages", refuse)
  await composer.press("Enter")
  await A.getByText("Something broke.").first().waitFor()
  await A.unroute("**/api/sessions/*/messages", refuse)
  await open("s_w2")
  assert((await composer.inputValue()) === "draft two", `each session should keep its own draft, got "${await composer.inputValue()}"`)
  await open("s_w1")
  assert((await composer.inputValue()) === "draft one", `a failed send should keep the draft, got "${await composer.inputValue()}"`)

  await A.route("**/api/sessions/*/messages", answer)
  await composer.press("Enter")
  await A.waitForFunction(() => document.querySelector("textarea[aria-label='Message to hortus']")?.value === "")
  await A.unroute("**/api/sessions/*/messages", answer)
  await open("s_w2")
  await open("s_w1")
  assert((await composer.inputValue()) === "", `a sent message should clear the draft, got "${await composer.inputValue()}"`)

  await A.getByRole("link", { name: /New session/ })
    .first()
    .click()
  await A.getByRole("heading", { name: "What should hortus work on?" }).waitFor()
  assert((await composer.inputValue()) === "", `a session draft should not leak into the new-session page, got "${await composer.inputValue()}"`)
  await composer.fill("a new idea")
  await A.getByRole("link", { name: "Schedules" }).click()
  await A.waitForURL(/schedules/)
  await A.getByRole("link", { name: /New session/ })
    .first()
    .click()
  await A.getByRole("heading", { name: "What should hortus work on?" }).waitFor()
  assert((await composer.inputValue()) === "a new idea", `the new-session draft should survive leaving the page, got "${await composer.inputValue()}"`)
  await open("s_w2")
  assert((await composer.inputValue()) === "draft two", `the new-session draft should not leak into a session, got "${await composer.inputValue()}"`)
})
