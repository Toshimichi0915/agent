import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("rv-mobsearch", async (t) => {
  const A = await t.page("light", { width: 380, height: 800 })
  await t.login(A, "admin", ADMIN_PW)
  await A.goto(`${t.BASE}/settings/profile`)
  await A.getByRole("heading", { name: "Profile" }).waitFor()
  await A.getByRole("button", { name: "Toggle sidebar" }).click()
  await A.getByRole("button", { name: "Search" }).click()
  await A.getByPlaceholder("Search sessions, data sources, workspaces, settings…").fill("security")
  await A.keyboard.press("Enter")
  await A.waitForURL((u) => u.pathname === "/settings/security")
  await A.waitForTimeout(600)
  const sheetOpen = await A.locator('[data-mobile="true"][data-sidebar="sidebar"]').isVisible()
  assert(
    !sheetOpen,
    "on a narrow screen, choosing a result from Search (opened from the sidebar) navigates but leaves the sidebar drawer open over the new page; the sidebar's own links close it",
  )
})
