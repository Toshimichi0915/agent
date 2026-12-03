import { run, assert, ADMIN_PW } from "./lib.mjs"

await run(
  "u5-lvwarn",
  7630,
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const dialog = A.getByRole("dialog")
    const warning = dialog.getByText("You already have a sign-in browser open")
    await A.goto(`${t.BASE}/settings/credentials`)
    await A.getByRole("button", { name: "Capture sign-in" }).click()
    await dialog.getByRole("button", { name: "Open sign-in browser" }).click()
    await dialog.getByText("Starting the browser").waitFor()
    await dialog.getByRole("button", { name: "Cancel" }).click()
    await dialog.waitFor({ state: "hidden" })
    await A.getByRole("button", { name: "Capture sign-in" }).click()
    await dialog.getByRole("button", { name: "Open sign-in browser" }).waitFor()
    let seen = 0
    for (let i = 0; i < 40 && !seen; i++) {
      seen = await warning.count()
      await A.waitForTimeout(100)
    }
    assert(
      !seen,
      `after cancelling a sign-in browser that was still starting and opening the dialog again, it says "You already have a sign-in browser open … Opening a new one closes the other, and a sign-in in it that was not saved is lost", although the only browser is the one the user just cancelled and never saw`,
    )
  },
  { vm: true },
)
