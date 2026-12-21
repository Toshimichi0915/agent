import { addApp } from "./fake-internet.mjs"
import { ADMIN_PW, assert, run } from "./lib.mjs"

run(
  "relay-escape-after-toast",
  async (t) => {
    const page = await t.page()
    await t.login(page, "admin", ADMIN_PW)
    const { id: ownerId } = (await t.api(page, "GET", "/api/snapshot")).body.me
    const { id } = (await t.api(page, "POST", "/api/workspaces", { name: "shop", ownerKind: "user", ownerId })).body
    await addApp(t, page, id, { name: "store", port: 3001, visibility: "public" })
    await page.goto(`${t.BASE}/w/${id}/apps`)
    await page.getByRole("button", { name: "Custom domain for store" }).click()
    const dialog = page.getByRole("dialog")
    await dialog.getByLabel("Domain name").fill("mybrand.net")
    await dialog.getByRole("button", { name: "Save custom domain" }).click()
    await page.getByText("Custom domain saved", { exact: false }).last().waitFor()
    await page.keyboard.press("Escape")
    await dialog.waitFor({ state: "hidden", timeout: 1000 }).catch(() => {
      throw new Error("Escape should close the dialog that has the focus, not only the message that has just appeared")
    })

    let answer
    const isHeld = new Promise((resolve) => (answer = resolve))
    await page.route("**/domain/check", async (route) => {
      await isHeld
      await route.continue()
    })
    await page.getByRole("button", { name: "Domain of store" }).click()
    await dialog.getByRole("button", { name: "Verify DNS now" }).click()
    await dialog.getByRole("button", { name: "Pause domain" }).click()
    const question = page.getByRole("alertdialog")
    await question.waitFor()
    answer()
    await page.getByText("see details below", { exact: false }).last().waitFor()
    await page.keyboard.press("Escape")
    await question.waitFor({ state: "hidden", timeout: 1000 })
    await page.waitForTimeout(200)
    assert(await dialog.isVisible(), "one press of Escape shouldn't close the dialog under the question too")
    await page.keyboard.press("Escape")
    await dialog.waitFor({ state: "hidden", timeout: 1000 })
  },
  { relay: true },
)
