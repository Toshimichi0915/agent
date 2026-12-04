import { run, assert, ADMIN_PW } from "./lib.mjs"

await run(
  "u2-orphan",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const vms = async () => (await t.api(A, "GET", "/api/snapshot")).body.loginVms
    const dialog = A.getByRole("dialog")
    await A.goto(`${t.BASE}/settings/credentials`)
    await A.getByRole("button", { name: "Capture sign-in" }).click()
    const started = A.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === "/api/login-vms")
    await dialog.getByRole("button", { name: "Open sign-in browser" }).click()
    await dialog.getByText("Starting the browser").waitFor()
    await dialog.getByRole("button", { name: "Cancel" }).click()
    await dialog.waitFor({ state: "hidden" })
    await started
    let left = []
    for (let i = 0; i < 40; i++) {
      left = await vms()
      if (left.length === 0) break
      await A.waitForTimeout(250)
    }
    assert(
      left.length === 0,
      `cancelling the dialog while "Starting the browser…" is shown leaves the sign-in browser running on the server (${left.length} still open). Nothing in the Console lists or closes it; it holds one of the server's sign-in browser slots (vm.max_login, 2 by default) for 15 minutes`,
    )
  },
  { vm: true },
)
