import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSchedule, seedSession } from "./seed.mjs"

await run("ss-focusnet", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  const planned = ["s_inbox1", "s_inbox2", "s_card", "s_blur", "s_moved", "s_menu", "s_sheet"]
  t.db((db) => {
    for (const id of planned) {
      seedSession(db, {
        id,
        workspaceId: wid,
        userId: me.id,
        minutesAgo: id === "s_card" ? 1 : 5,
        status: "awaiting_approval",
        events: [
          ["plan", "user_msg", { text: "Fix the bug", userId: me.id, attachmentIds: [] }],
          ["plan", "tool_call", { callId: "p1", name: "submit_plan", args: {} }],
        ],
        approval: { kind: "plan_to_execution", payload: { callId: "p1", planMd: "## Plan\n1. Do it.", credentialIds: [], mcpServerIds: [] } },
      })
    }
    seedSession(db, { id: "s_poke", workspaceId: wid, userId: me.id, events: [["plan", "user_msg", { text: "Hello", userId: me.id, attachmentIds: [] }]] })
    seedSession(db, { id: "s_gone", workspaceId: wid, userId: me.id, events: [["plan", "user_msg", { text: "Hello", userId: me.id, attachmentIds: [] }]] })
    seedSession(db, {
      id: "s_typing",
      workspaceId: wid,
      userId: me.id,
      status: "running",
      events: [["plan", "user_msg", { text: "Clean up", userId: me.id, attachmentIds: [] }]],
    })
    seedSession(db, {
      id: "s_exec",
      workspaceId: wid,
      userId: me.id,
      mode: "execution",
      entry_mode: "direct_execution",
      events: [["execution", "user_msg", { text: "Deploy", userId: me.id, attachmentIds: [] }]],
    })
    seedSchedule(db, { id: "sch_a", workspaceId: wid, userId: me.id })
    seedSchedule(db, { id: "sch_b", workspaceId: wid, userId: me.id })
    seedSession(db, {
      id: "s_run",
      workspaceId: wid,
      userId: null,
      status: "done",
      is_scheduled: 1,
      schedule_id: "sch_a",
      schedule_prompt: "Summarize what changed.",
      events: [["plan", "user_msg", { text: "Summarize", userId: null, attachmentIds: [] }]],
    })
  })
  let pokes = 0
  const change = async (sql, ...args) => {
    t.db((db) => db.prepare(sql).run(...args))
    await t.api(A, "PATCH", "/api/sessions/s_poke", { title: `poke ${++pokes}` })
  }
  const decide = (id) =>
    change(
      "UPDATE approvals SET status = 'rejected', decided_by_user_id = ?, reason = 'No.', decided_at = ? WHERE session_id = ?",
      me.id,
      new Date().toISOString(),
      id,
    )
  const focus = () =>
    A.evaluate(() => {
      const el = document.activeElement
      if (!el || el === document.body) return "body"
      if (el.hasAttribute("data-pending-approval")) return "card"
      const overlay = el.closest("[role=dialog],[role=menu]")
      if (overlay) return overlay.getAttribute("role")
      return el.getAttribute("aria-label") ?? (el.id ? `#${el.id}` : `${el.tagName.toLowerCase()} ${el.textContent?.trim().slice(0, 30)}`)
    })
  const settle = () => A.waitForTimeout(400)
  const landsOn = async (want) => {
    for (let i = 0; i < 50 && (await focus()) !== want; i++) await A.waitForTimeout(100)
    return (await focus()) === want
  }
  const open = async (id) => {
    await A.goto(`${t.BASE}/w/${wid}/s/${id}`)
    await A.getByLabel("Message to hortus").waitFor()
  }

  await A.goto(`${t.BASE}/w/${wid}`)
  await A.locator("#main")
    .getByRole("link", { name: /s_card/ })
    .focus()
  await A.keyboard.press("Enter")
  await A.getByRole("button", { name: "Approve" }).waitFor()
  assert(await landsOn("card"), `following a Recent sessions link should land on the waiting request, got ${await focus()}`)

  await A.goto(`${t.BASE}/inbox`)
  await A.locator("#main")
    .getByRole("link", { name: /s_inbox2/ })
    .focus()
  await A.keyboard.press("Control+k")
  await A.getByRole("dialog").getByRole("combobox").fill("s_card")
  await A.getByRole("dialog")
    .getByRole("option", { name: /s_card/ })
    .waitFor()
  await A.keyboard.press("Enter")
  await A.getByRole("button", { name: "Approve" }).waitFor()
  assert(await landsOn("card"), `opening a session from search should land on the waiting request, got ${await focus()}`)

  await A.goto(`${t.BASE}/inbox`)
  await A.locator("#main")
    .getByRole("link", { name: /s_inbox1/ })
    .focus()
  await decide("s_inbox1")
  await A.locator("#main")
    .getByRole("link", { name: /s_inbox1/ })
    .waitFor({ state: "detached" })
  await settle()
  assert(
    /^section Waiting for a decision/.test(await focus()),
    `Inbox: a waiting request decided elsewhere under the focus should leave focus on its section, got ${await focus()}`,
  )

  await A.goto(`${t.BASE}/w/${wid}/schedules`)
  await A.locator("#main")
    .getByRole("link", { name: /ago|now/ })
    .first()
    .focus()
  await change("DELETE FROM schedules WHERE id = 'sch_a'")
  await A.getByText("sch_a").waitFor({ state: "detached" })
  await settle()
  assert((await focus()) === "#main", `Schedules: a schedule removed elsewhere under the focus should leave focus on the page, got ${await focus()}`)

  await A.getByRole("link", { name: /s_gone/ }).focus()
  await change("DELETE FROM sessions WHERE id = 's_gone'")
  await A.getByRole("link", { name: /s_gone/ }).waitFor({ state: "detached" })
  await settle()
  assert((await focus()) !== "body", "Sidebar: a session removed elsewhere under the focus should not drop focus to the page body")
  const sidebar = await focus()

  await open("s_card")
  await A.getByRole("button", { name: "Approve" }).focus()
  await decide("s_card")
  await A.getByText(/Changes requested by admin/).waitFor()
  await settle()
  console.log(`focus after the card was decided elsewhere: ${await focus()}`)
  assert((await focus()) !== "body", "Session: a request decided elsewhere under the focus should not drop focus to the page body")

  await open("s_blur")
  await A.getByRole("button", { name: "Approve" }).focus()
  await A.evaluate(() => document.activeElement.blur())
  await decide("s_blur")
  await A.getByText(/Changes requested by admin/).waitFor()
  await settle()
  assert((await focus()) === "body", `focus the person took off the button themselves should be left alone, got ${await focus()}`)

  await open("s_moved")
  await A.getByRole("button", { name: "Approve" }).focus()
  await A.getByRole("button", { name: "Details" }).focus()
  await decide("s_moved")
  await A.getByText(/Changes requested by admin/).waitFor()
  await settle()
  assert(/Details/.test(await focus()), `focus the person moved to another control should stay there, got ${await focus()}`)

  await open("s_menu")
  await A.getByRole("button", { name: "Approve" }).focus()
  await A.getByRole("button", { name: "Session actions" }).click()
  await A.getByRole("menuitem", { name: "Rename" }).waitFor()
  await decide("s_menu")
  await A.getByText(/Changes requested by admin/).waitFor()
  await settle()
  assert((await focus()) === "menu", `an open menu should keep the focus while the page changes, got ${await focus()}`)
  await A.keyboard.press("Escape")
  await A.getByRole("menu").waitFor({ state: "detached" })
  await settle()
  assert((await focus()) === "Session actions", `closing the menu should return focus to its button, got ${await focus()}`)

  await open("s_sheet")
  await A.getByRole("button", { name: "Request changes" }).focus()
  await A.getByRole("button", { name: "Details" }).click()
  await A.getByRole("dialog").waitFor()
  await decide("s_sheet")
  await A.locator("#main")
    .getByText(/Changes requested by admin/)
    .waitFor()
  await settle()
  assert((await focus()) === "dialog", `an open sheet should keep the focus while the page changes, got ${await focus()}`)
  await A.keyboard.press("Escape")
  await A.getByRole("dialog").waitFor({ state: "detached" })
  await settle()
  assert(/Details/.test(await focus()), `closing the sheet should return focus to its button, got ${await focus()}`)

  await open("s_exec")
  await A.getByRole("button", { name: "Add credential or connector" }).click()
  await A.getByRole("dialog").getByRole("heading", { name: "Add a credential or connector" }).waitFor()
  await change("UPDATE sessions SET status = 'aborted', closed = ? WHERE id = 's_exec'", new Date().toISOString())
  await A.locator("#main").getByText("This session was aborted by a person.").waitFor()
  await settle()
  assert((await focus()) === "dialog", `a dialog whose opener disappeared should keep the focus while it is open, got ${await focus()}`)
  await A.getByRole("dialog").getByRole("button", { name: "Cancel" }).click()
  await A.getByRole("dialog").waitFor({ state: "detached" })
  await settle()
  assert((await focus()) !== "body", "closing a dialog whose opener disappeared should not drop focus to the page body")
  const orphan = await focus()

  await open("s_typing")
  const composer = A.getByLabel("Message to hortus")
  await composer.focus()
  const typed = "typing while the agent works"
  for (const [index, letter] of [...typed].entries()) {
    t.db((db) =>
      db
        .prepare("INSERT INTO session_events (session_id, seq, mode, kind, payload, created) VALUES ('s_typing', ?, 'plan', 'assistant_msg', ?, ?)")
        .run(index + 2, JSON.stringify({ text: `Step ${index}` }), new Date().toISOString()),
    )
    void t.api(A, "PATCH", "/api/sessions/s_poke", { title: `stream ${index}` })
    await A.keyboard.type(letter, { delay: 40 })
  }
  await A.getByText(`Step ${typed.length - 1}`, { exact: true }).waitFor()
  await settle()
  assert((await composer.inputValue()) === typed, `typing in the composer while the transcript grows should lose nothing, got "${await composer.inputValue()}"`)
  assert(await composer.evaluate((el) => el === document.activeElement), `the composer should keep the focus while the transcript grows, got ${await focus()}`)
  console.log(`focus after sidebar removal: ${sidebar}; after closing an orphaned dialog: ${orphan}`)
})
