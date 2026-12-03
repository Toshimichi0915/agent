import { run, assert, ADMIN_PW } from "./lib.mjs"

await run("rv-selfdisable", 7532, async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  await A.goto(`${t.BASE}/settings/admin/users`)
  await A.getByRole("button", { name: "Actions for admin" }).click()
  const menu = A.getByRole("menu")
  await menu.getByText("You can't disable your own account.").waitFor()
  const items = await menu.getByRole("menuitem").allInnerTexts()
  assert(
    items.some((i) => /disable/i.test(i)),
    `in your own row's actions menu, "You can't disable your own account." is a plain paragraph inside role=menu, not a (disabled) menu item, so arrow-key and screen-reader users never reach it (the menu items are only: ${items.join(" | ")})`,
  )
})
