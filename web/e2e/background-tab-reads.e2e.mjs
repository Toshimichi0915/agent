import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedNotification, seedSession } from "./seed.mjs"

await run("r12-bgread", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  t.db((db) =>
    seedSession(db, {
      id: "s_long",
      workspaceId: wid,
      userId: me.id,
      title: "Long task",
      status: "running",
      events: [["plan", "user_msg", { text: "Research the migration", userId: me.id, attachmentIds: [] }]],
    }),
  )

  const background = await A.context().newPage()
  await background.addInitScript(() => {
    Object.defineProperty(document, "visibilityState", { get: () => "hidden" })
    Object.defineProperty(document, "hidden", { get: () => true })
  })
  await background.goto(`${t.BASE}/w/${wid}/s/s_long`)
  await background.getByText("Research the migration").waitFor()
  await A.goto(`${t.BASE}/inbox`)
  await A.getByText("You're all caught up.").waitFor()

  t.db((db) =>
    seedNotification(db, {
      workspace_id: wid,
      user_id: me.id,
      session_id: "s_long",
      event_type: "plan_approval_needed",
      title: "A plan needs approval",
      console_url: `/w/${wid}/s/s_long`,
    }),
  )
  await t.api(A, "PATCH", "/api/sessions/s_long", { title: "Long task" })
  await A.waitForTimeout(2500)
  const unread = (await t.api(A, "GET", "/api/snapshot")).body.notifications.filter((n) => !n.read).length
  const badge = await A.getByRole("link", { name: /Inbox/ }).first().innerText()
  assert(
    unread === 1,
    `a session left open in a background tab marks every new notification for it as read at once, so "A plan needs approval" never shows as unread in the tab the user is looking at (unread now: ${unread}, sidebar Inbox link: ${JSON.stringify(badge)})`,
  )
})
