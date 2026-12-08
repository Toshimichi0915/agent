import { ADMIN_PW, assert, run } from "./lib.mjs"

await run(
  "u4-relogin",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const dialog = A.getByRole("dialog")
    await A.goto(`${t.BASE}/settings/credentials`)
    await A.getByRole("button", { name: "Capture sign-in" }).click()
    await dialog.getByRole("button", { name: "Open sign-in browser" }).click()
    await dialog.getByText(/Starting the browser/).waitFor()
    await dialog.getByRole("button", { name: "Cancel" }).click()
    await dialog.waitFor({ state: "hidden" })

    await A.getByRole("button", { name: "Capture sign-in" }).click()
    const warned = await dialog.getByText("You already have a sign-in browser open").isVisible()
    await dialog.getByRole("button", { name: "Open sign-in browser" }).click()
    const outcome = await Promise.race([
      dialog
        .getByText(/closes by itself in/)
        .waitFor({ timeout: 60000 })
        .then(() => "opened"),
      dialog
        .getByRole("alert")
        .waitFor({ timeout: 60000 })
        .then(async () => (await dialog.getByRole("alert").innerText()).replace(/\s+/g, " ")),
    ])
    assert(
      outcome === "opened",
      `cancelling the sign-in dialog while its browser is starting and then opening it again ${warned ? 'first warns "You already have a sign-in browser open" (the one just cancelled), then ' : ""}fails with "${outcome}": the browser that is "in use" is the person's own cancelled one, which is gone a few seconds later, and "Could not save" does not describe a browser that failed to open`,
    )
  },
  { vm: true, config: { vm: { mem_mb: 1024, scratch_mb: 1024, max_login: 1 } } },
)
