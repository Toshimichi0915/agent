import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run("u3-detfoc", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  t.db((db) =>
    seedSession(db, {
      id: "s_w",
      workspaceId: wid,
      userId: me.id,
      title: "Waiting",
      events: [
        ["plan", "user_msg", { text: "hi", userId: me.id, attachmentIds: [] }],
        ["plan", "assistant_msg", { text: "Hello there" }],
      ],
    }),
  )
  await A.goto(`${t.BASE}/w/${wid}/s/s_w`)
  await A.getByText("Hello there").waitFor()
  const details = A.getByRole("button", { name: "Details" })
  for (const close of ["Escape", "Close button"]) {
    await details.focus()
    await A.keyboard.press("Enter")
    const sheet = A.getByRole("dialog", { name: "Session details" })
    await sheet.waitFor()
    if (close === "Escape") await A.keyboard.press("Escape")
    else await sheet.getByRole("button", { name: "Close" }).click()
    await sheet.waitFor({ state: "hidden" })
    await A.waitForTimeout(300)
    const focused = await A.evaluate(() => (document.activeElement === document.body ? "the page body" : document.activeElement?.outerHTML.slice(0, 80)))
    assert(
      await details.evaluate((el) => el === document.activeElement),
      `after closing the Session details sheet (${close}) the keyboard focus is on ${focused} instead of the Details button that opened it; keyboard and screen-reader users are thrown back to the top of the page`,
    )
  }
})
