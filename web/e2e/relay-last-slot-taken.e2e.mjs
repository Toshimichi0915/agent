import { ADMIN_PW, assert, run } from "./lib.mjs"

run(
  "relay-last-slot-taken",
  async (t) => {
    t.internet.relay.changePolicy({ max_web_sites: 1 })
    const page = await t.page()
    await t.login(page, "admin", ADMIN_PW)
    const { id: ownerId } = (await t.api(page, "GET", "/api/snapshot")).body.me
    const { id } = (await t.api(page, "POST", "/api/workspaces", { name: "shop", ownerKind: "user", ownerId })).body

    await page.goto(`${t.BASE}/w/${id}/apps`)
    await page.getByText("Published apps: 0 / 1").waitFor()
    await page.getByRole("button", { name: "New web app" }).click()
    const dialog = page.getByRole("dialog")
    await dialog.getByLabel("Name").fill("store")
    await dialog.getByLabel("Start command").fill("npm start")
    await page.evaluate(() => {
      window.isWrong = false
      new MutationObserver(() => {
        window.isWrong ||= !!document.querySelector("[role=dialog] [aria-label='Published app limit']")
      }).observe(document.body, { subtree: true, childList: true })
    })
    await dialog.getByRole("button", { name: "Add app" }).click()
    await dialog.waitFor({ state: "detached" })
    assert(
      !(await page.evaluate(() => window.isWrong)),
      "the app got the last slot, so the dialog shouldn't ask to swap it or save it as turned off before it closes",
    )
  },
  { relay: true },
)
