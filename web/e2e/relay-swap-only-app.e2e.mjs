import { addApp } from "./fake-internet.mjs"
import { ADMIN_PW, assert, run } from "./lib.mjs"

run(
  "relay-swap-only-app",
  async (t) => {
    t.internet.relay.changePolicy({ max_web_sites: 1 })
    const page = await t.page()
    await t.login(page, "admin", ADMIN_PW)
    const { id: ownerId } = (await t.api(page, "GET", "/api/snapshot")).body.me
    const { id } = (await t.api(page, "POST", "/api/workspaces", { name: "shop", ownerKind: "user", ownerId })).body
    await addApp(t, page, id, { name: "store", port: 3001 })
    await addApp(t, page, id, { name: "draft", port: 3002, enabled: false })

    await page.goto(`${t.BASE}/w/${id}/apps`)
    await page.getByRole("button", { name: "Actions for draft" }).click()
    await page.getByRole("menuitem", { name: "Turn on", exact: true }).click()
    const dialog = page.getByRole("dialog")
    await dialog.getByRole("radio", { name: "store", exact: false }).waitFor()
    await page.evaluate(() => {
      window.isWrong = false
      new MutationObserver(() => {
        window.isWrong ||= !!document.querySelector("[role=dialog]")?.textContent.includes("No active apps you can swap")
      }).observe(document.body, { subtree: true, childList: true, characterData: true })
    })
    await dialog.getByRole("button", { name: "Swap & turn on" }).click()
    await dialog.waitFor({ state: "detached" })
    assert(
      !(await page.evaluate(() => window.isWrong)),
      "the swap with the only active app worked, so the dialog shouldn't say that no app can be swapped before it closes",
    )
  },
  { relay: true },
)
