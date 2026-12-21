import { addApp } from "./fake-internet.mjs"
import { ADMIN_PW, assert, run } from "./lib.mjs"

run(
  "relay-swap-choice-gone",
  async (t) => {
    t.internet.relay.changePolicy({ max_web_sites: 2 })
    const page = await t.page()
    await t.login(page, "admin", ADMIN_PW)
    const { id: ownerId } = (await t.api(page, "GET", "/api/snapshot")).body.me
    const { id } = (await t.api(page, "POST", "/api/workspaces", { name: "shop", ownerKind: "user", ownerId })).body
    await addApp(t, page, id, { name: "store", port: 3001 })
    await addApp(t, page, id, { name: "blog", port: 3002 })
    await addApp(t, page, id, { name: "draft", port: 3003, enabled: false })
    await addApp(t, page, id, { name: "wiki", port: 3004, enabled: false })
    const { webSites } = (await t.api(page, "GET", "/api/snapshot")).body
    const idOf = (name) => webSites.find((site) => site.name === name).id

    await page.goto(`${t.BASE}/w/${id}/apps`)
    await page.getByRole("button", { name: "Actions for draft" }).click()
    await page.getByRole("menuitem", { name: "Turn on", exact: true }).click()
    const dialog = page.getByRole("dialog")
    await dialog.getByRole("radio", { name: "blog", exact: false }).check()

    const swapped = await t.api(page, "POST", `/api/web-sites/${idOf("wiki")}/enabled`, { enabled: true, swapSiteId: idOf("blog") })
    assert(swapped.status === 200, `someone else's swap should work: ${JSON.stringify(swapped)}`)
    await dialog.getByRole("radio", { name: "wiki", exact: false }).waitFor()
    assert(
      !(await dialog.getByRole("radio", { name: "store", exact: false }).isChecked()),
      "when the chosen app is gone, another one that nobody chose shouldn't take its place",
    )
    const gone = "The selected app isn't active anymore. Choose another one to turn off."
    await dialog.getByRole("status").getByText(gone).waitFor()
    const swap = dialog.getByRole("button", { name: "Swap & turn on" })
    assert(await swap.isDisabled(), "there is nothing to swap with until the person has chosen again")
    await dialog.getByRole("radio", { name: "store", exact: false }).check()
    await dialog.getByText(gone).waitFor({ state: "hidden" })
    assert(await swap.isEnabled(), "a new choice can be swapped")

    await t.api(page, "POST", `/api/web-sites/${idOf("draft")}/enabled`, { enabled: true, swapSiteId: idOf("store") })
    await dialog.getByRole("status").getByText("Someone else turned on draft in the meantime.").waitFor()
    await dialog.getByRole("heading", { name: "draft is already on" }).waitFor()
    assert((await dialog.getByRole("radio").count()) === 0, "nothing has to be turned off for an app that is already on")
    await dialog.getByRole("button", { name: "Done" }).click()
    await dialog.waitFor({ state: "hidden" })

    await page.getByRole("button", { name: "Actions for store" }).click()
    await page.getByRole("menuitem", { name: "Edit", exact: true }).click()
    await dialog.getByRole("switch", { name: "Turned on" }).click()
    await dialog.getByRole("radio", { name: "draft", exact: false }).check()
    const save = dialog.getByRole("button", { name: "Swap & save" })
    assert(await save.isEnabled(), "the form should offer the swap")
    await t.api(page, "POST", `/api/web-sites/${idOf("blog")}/enabled`, { enabled: true, swapSiteId: idOf("draft") })
    await dialog.getByRole("status").getByText(gone).waitFor()
    assert(await save.isDisabled(), "the form shouldn't swap with an app that nobody chose either")
    await t.api(page, "POST", `/api/web-sites/${idOf("store")}/enabled`, { enabled: true, swapSiteId: idOf("blog") })
    await dialog.getByRole("button", { name: "Save", exact: true }).waitFor()
    assert((await dialog.getByRole("radio", { name: "store", exact: false }).count()) === 0, "an app can't make room for itself")
  },
  { relay: true },
)
