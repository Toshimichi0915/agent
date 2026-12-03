import { run, assert, ADMIN_PW } from "./lib.mjs"

await run(
  "u2-orphan",
  7574,
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const vms = async () => (await t.api(A, "GET", "/api/snapshot")).body.loginVms
    const dialog = A.getByRole("dialog")
    await A.goto(`${t.BASE}/settings/credentials`)
    await A.getByRole("button", { name: "Capture sign-in" }).click()
    await dialog.getByRole("button", { name: "Open sign-in browser" }).click()
    await dialog.getByText("Starting the browser").waitFor()
    await dialog.getByRole("button", { name: "Cancel" }).click()
    await dialog.waitFor({ state: "hidden" })
    let left = []
    for (let i = 0; i < 40; i++) {
      await A.waitForTimeout(1000)
      left = await vms()
      if (i >= 20 && left.length === 0) break
    }
    assert(
      left.length === 0,
      `cancelling the dialog while "Starting the browser…" is shown leaves the sign-in browser running on the server (${left.length} still open). Nothing in the Console lists or closes it; it holds one of the server's sign-in browser slots (vm.max_login, 2 by default) for 15 minutes`,
    )
  },
  { vm: true },
)
