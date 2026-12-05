import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run("ss-focus", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  const ids = ["s_composer", "s_transcript", "s_sidebar", "s_dialog", "s_end", "s_endside"]
  t.db((db) => {
    for (const id of ids) {
      seedSession(db, {
        id,
        workspaceId: wid,
        userId: me.id,
        title: id,
        status: "running",
        events: [
          ["plan", "user_msg", { text: "Clean up", userId: me.id, attachmentIds: [] }],
          ["plan", "tool_call", { callId: "c1", name: "Read", args: { path: "README.md" } }],
          ["plan", "tool_result", { callId: "c1", name: "Read", output: "hello", isError: false }],
        ],
      })
    }
  })
  const change = async (id, sql, ...args) => {
    t.db((db) => db.prepare(sql).run(...args))
    await t.api(A, "PATCH", `/api/sessions/${id}`, { title: `${id} now` })
  }
  const plan = async (id) => {
    t.db((db) =>
      db
        .prepare(
          "INSERT INTO approvals (id, session_id, requested_by_user_id, status, created, kind, payload) VALUES (?, ?, ?, 'pending', ?, 'plan_to_execution', ?)",
        )
        .run(`a_${id}`, id, me.id, new Date().toISOString(), JSON.stringify({ planMd: "## Plan\n1. Do it.", credentialIds: [], mcpServerIds: [] })),
    )
    await change(id, "UPDATE sessions SET status = 'awaiting_approval' WHERE id = ?", id)
    await A.locator("[data-pending-approval]").waitFor()
    await A.waitForTimeout(300)
  }
  const open = async (id) => {
    await A.goto(`${t.BASE}/w/${wid}/s/${id}`)
    await A.getByRole("button", { name: /Stop the agent/ }).waitFor()
  }
  const focus = () =>
    A.evaluate(() => {
      const el = document.activeElement
      if (!el || el === document.body) return "body"
      if (el.closest("[data-pending-approval]")) return "card"
      if (el.closest("[role=dialog]")) return "dialog"
      return el.getAttribute("aria-label") ?? el.textContent?.trim().slice(0, 30)
    })

  await open("s_composer")
  await A.getByLabel("Message to hortus").fill("a draft")
  await plan("s_composer")
  assert((await focus()) === "card", `a plan arriving while the person is in the composer should take focus, got ${await focus()}`)
  await A.getByRole("button", { name: "Request changes" }).click()
  await A.getByLabel("What should change?").press("Escape")
  await A.getByLabel("What should change?").waitFor({ state: "hidden" })
  assert(
    await A.getByRole("button", { name: "Request changes" }).evaluate((el) => el === document.activeElement),
    "Escape should close the reason form and return focus to its button",
  )

  await open("s_transcript")
  await A.getByRole("button", { name: /Read README.md/ }).focus()
  await plan("s_transcript")
  assert(/README.md/.test(await focus()), `focus inside the transcript should stay put, got ${await focus()}`)

  await open("s_sidebar")
  await A.getByRole("link", { name: "Schedules" }).focus()
  await plan("s_sidebar")
  assert((await focus()) === "Schedules", `focus in the sidebar should stay put, got ${await focus()}`)

  await open("s_dialog")
  await A.getByRole("button", { name: "Session actions" }).click()
  await A.getByRole("menuitem", { name: "Rename" }).click()
  await A.getByRole("dialog").getByLabel("Title").fill("typing a new title")
  await plan("s_dialog")
  assert((await focus()) === "dialog", `focus in an open dialog should stay put, got ${await focus()}`)
  assert((await A.getByRole("dialog").getByLabel("Title").inputValue()) === "typing a new title", "the dialog should keep what was typed")

  await open("s_end")
  await A.getByLabel("Message to hortus").fill("a draft")
  await change("s_end", "UPDATE sessions SET status = 'aborted', closed = ? WHERE id = ?", new Date().toISOString(), "s_end")
  await A.getByText("This session was aborted by a person.").waitFor()
  await A.waitForTimeout(300)
  assert((await focus()) === "Conversation", `when the session ends under the composer, focus should move to the conversation, got ${await focus()}`)

  await open("s_endside")
  await A.getByRole("link", { name: "Schedules" }).focus()
  await change("s_endside", "UPDATE sessions SET status = 'aborted', closed = ? WHERE id = ?", new Date().toISOString(), "s_endside")
  await A.getByText("This session was aborted by a person.").waitFor()
  await A.waitForTimeout(300)
  assert((await focus()) === "Schedules", `focus in the sidebar should stay put when the session ends, got ${await focus()}`)
})
