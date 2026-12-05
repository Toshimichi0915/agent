import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run("u4-older", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "busy", ownerKind: "user", ownerId: me.id })).body.id
  t.db((db) => {
    for (let i = 1; i <= 34; i++) seedSession(db, { id: `s_${i}`, workspaceId: wid, userId: me.id, title: `Session ${i}`, minutesAgo: i })
  })
  await A.goto(`${t.BASE}/w/${wid}`)
  const more = A.getByRole("button", { name: "Show 4 older" })
  await more.focus()
  await A.keyboard.press("Enter")
  await A.getByRole("link", { name: /Session 34$/ }).waitFor()
  const focused = await A.evaluate(() => {
    const el = document.activeElement
    return el === document.body || !el ? "body" : `${el.tagName} "${(el.textContent ?? "").trim().slice(0, 40)}"`
  })
  assert(
    focused !== "body",
    `pressing Enter on "Show 4 older" in the sidebar removes the button and drops keyboard focus to the page body, so a keyboard user has to tab through the whole page again to reach the sessions that just appeared`,
  )
})
