import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("rv-selfreset", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  await A.goto(`${t.BASE}/settings/admin/users`)
  await A.getByRole("button", { name: "Actions for admin" }).click()
  const item = A.getByRole("menuitem", { name: /^Reset password/ })
  await item.waitFor()
  const offered = (await item.getAttribute("aria-disabled")) !== "true"
  let shown = false
  if (offered) {
    await item.click()
    await A.getByRole("alertdialog").getByRole("button", { name: "Reset password" }).click()
    shown = await A.getByRole("dialog", { name: "Temporary password" })
      .waitFor({ timeout: 4000 })
      .then(
        () => true,
        () => false,
      )
  }
  const where = new URL(A.url()).pathname
  const old = await t.api(A, "POST", "/api/auth/login", { username: "admin", password: ADMIN_PW })
  assert(
    !offered || shown,
    `resetting your own password signs you out (now on ${where}) before the temporary password is shown; the old password no longer works (login answers ${old.status}), so an admin without a passkey is locked out of their account`,
  )
  if (offered) return
  assert(old.status === 200, `the admin's own password stopped working (login answers ${old.status})`)
  assert(
    /Security → Change password/.test(await item.innerText()),
    "the unavailable “Reset password” item on your own row doesn't say where to change your own password",
  )
  let reached = false
  for (let i = 0; i < 6 && !reached; i++) {
    await A.keyboard.press("ArrowDown")
    await A.waitForTimeout(150)
    reached = await item.evaluate((el) => el === document.activeElement)
  }
  assert(reached, "the unavailable “Reset password” item on your own row can't be reached with the arrow keys")
  await A.keyboard.press("Enter")
  await A.waitForTimeout(500)
  assert(
    (await A.getByRole("alertdialog").count()) === 0 && where === "/settings/admin/users",
    "pressing Enter on the unavailable “Reset password” item still started a reset",
  )
})
