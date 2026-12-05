import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("v102-skew", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  await A.addInitScript(() => {
    const realNow = Date.now
    Date.now = () => realNow() + 15 * 60_000
  })
  await A.goto(`${t.BASE}/settings/ssh-keys`)
  await A.getByRole("button", { name: "Add SSH key" }).first().click()
  const dialog = A.getByRole("dialog")
  await dialog.waitFor()
  const stale = await dialog.getByRole("heading", { name: "Sign in again to add a key" }).count()
  assert(
    stale === 0,
    "right after signing in, a person whose computer clock runs 15 minutes fast should be able to add an SSH key, but the Console tells them to sign in again (and will after every sign-in), because it judges the sign-in's age with the browser's clock",
  )
})
