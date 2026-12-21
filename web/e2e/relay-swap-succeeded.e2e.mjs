import { addApp } from "./fake-internet.mjs"
import { ADMIN_PW, assert, run } from "./lib.mjs"

run(
  "relay-swap-succeeded",
  async (t) => {
    t.internet.relay.changePolicy({ max_web_sites: 2 })
    const page = await t.page()
    await t.login(page, "admin", ADMIN_PW)
    const { id: ownerId } = (await t.api(page, "GET", "/api/snapshot")).body.me
    const { id } = (await t.api(page, "POST", "/api/workspaces", { name: "shop", ownerKind: "user", ownerId })).body
    await addApp(t, page, id, { name: "store", port: 3001 })
    await addApp(t, page, id, { name: "blog", port: 3002 })
    await addApp(t, page, id, { name: "draft", port: 3003, enabled: false })

    await page.goto(`${t.BASE}/w/${id}/apps`)
    await page.getByRole("button", { name: "Actions for draft" }).click()
    await page.getByRole("menuitem", { name: "Turn on", exact: true }).click()
    const dialog = page.getByRole("dialog")
    await dialog.getByRole("radio", { name: "blog", exact: false }).check()
    await page.evaluate(() => {
      window.announced = []
      new MutationObserver(() => {
        const text = document.querySelector("[role=dialog] [role=status]")?.textContent
        if (text) window.announced.push(text)
      }).observe(document.body, { subtree: true, childList: true, characterData: true })
    })
    await dialog.getByRole("button", { name: "Swap & turn on" }).click()
    await dialog.waitFor({ state: "detached" })
    const announced = await page.evaluate(() => [...new Set(window.announced)])
    assert(announced.length === 0, `the swap worked, so the dialog shouldn't ask for another choice before it closes: ${announced}`)
  },
  { relay: true },
)
