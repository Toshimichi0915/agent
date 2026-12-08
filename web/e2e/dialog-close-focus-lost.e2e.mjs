import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run("u5-dlgfoc", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  t.db((db) => seedSession(db, { id: "s_w", workspaceId: wid, userId: me.id, title: "Chat", events: [["plan", "assistant_msg", { text: "Hello" }]] }))
  const where = () => A.evaluate(() => (document.activeElement === document.body ? "the page body" : document.activeElement?.outerHTML.slice(0, 80)))
  const dialog = A.getByRole("dialog")
  const lost = []
  const check = async (what) => {
    await dialog.waitFor({ state: "hidden" })
    await A.waitForTimeout(400)
    if (await A.evaluate(() => document.activeElement === document.body)) lost.push(`${what}: focus is on ${await where()}`)
  }

  await A.goto(`${t.BASE}/w/${wid}/schedules`)
  await A.getByRole("button", { name: "New schedule" }).press("Enter")
  await dialog.getByRole("button", { name: "Cancel" }).press("Enter")
  await check(`Schedules → "New schedule" → Cancel`)

  await A.goto(`${t.BASE}/w/${wid}/s/s_w`)
  await A.getByText("Hello", { exact: true }).waitFor()
  await A.getByRole("button", { name: "Session actions" }).press("Enter")
  await A.getByRole("menuitem", { name: "Rename" }).press("Enter")
  await dialog.getByLabel("Title").press("Escape")
  await check(`Session actions → "Rename" → Escape`)

  await A.goto(`${t.BASE}/settings/credentials`)
  await A.getByRole("button", { name: "Capture sign-in" }).press("Enter")
  await dialog.getByRole("button", { name: "Cancel" }).press("Enter")
  await check(`Credentials → "Capture sign-in" → Cancel (the same happens after "Discard" on an open sign-in browser)`)

  assert(
    !lost.length,
    `closing these dialogs with the keyboard drops focus to the start of the page instead of returning it to the button that opened them (both have a first field with React autoFocus, which probably runs before the dialog records where focus came from; "New credential", which has none, returns focus correctly):\n  ${lost.join("\n  ")}`,
  )
})
