import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run("u2-earlier", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  const events = Array.from({ length: 300 }, (_, i) => ["plan", "assistant_msg", { text: `Answer number ${i + 1}` }])
  t.db((db) => seedSession(db, { id: "s_long", workspaceId: wid, userId: me.id, title: "Long", events }))
  await A.goto(`${t.BASE}/w/${wid}/s/s_long`)
  await A.getByText("Answer number 300", { exact: true }).waitFor()
  const conversation = A.getByRole("region", { name: "Conversation" })
  await conversation.evaluate((el) => (el.scrollTop = 0))
  const earlier = A.getByRole("button", { name: /Show earlier messages/ })
  await earlier.click()
  await A.waitForTimeout(300)
  const inView = await A.getByText("Answer number 101", { exact: true }).evaluate((el) => {
    const box = el.getBoundingClientRect()
    const view = el.closest("[aria-label='Conversation']").getBoundingClientRect()
    return box.bottom > view.top && box.top < view.bottom
  })
  assert(
    inView,
    `after "Show earlier messages" the reader loses their place: the message that was at the top ("Answer number 101") is pushed far below the visible area and the view now shows the oldest newly loaded entries`,
  )
})
