import { run, assert, ADMIN_PW } from "./lib.mjs"

await run(
  "u2-escdisc",
  7576,
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const vms = async () => (await t.api(A, "GET", "/api/snapshot")).body.loginVms
    const dialog = A.getByRole("dialog")
    await A.goto(`${t.BASE}/settings/credentials`)
    await A.getByRole("button", { name: "Capture sign-in" }).click()
    await dialog.getByRole("button", { name: "Open sign-in browser" }).click()
    await dialog.locator("canvas").waitFor({ timeout: 60000 })
    await dialog.getByLabel("Credential name").fill("grafana-login")
    await A.keyboard.press("Escape")
    await A.waitForTimeout(1500)
    const confirmAsked = await A.getByRole("alertdialog").isVisible()
    assert(
      confirmAsked || ((await dialog.isVisible()) && (await vms()).length === 1),
      "pressing Escape in a form field of the sign-in dialog closes it at once and throws away the sign-in browser (and the sign-in the user did in it) without asking",
    )
  },
  { vm: true },
)
