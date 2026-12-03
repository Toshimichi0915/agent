import { run, ADMIN_PW } from "./lib.mjs"

await run("reconnect-banner", 7469, async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  await A.goto(`${t.BASE}/settings/admin/groups`)
  await A.getByRole("heading", { name: "Groups" }).waitFor()
  const banner = A.getByRole("status").filter({ hasText: "Reconnecting" })
  await banner.waitFor({ state: "hidden" })
  await t.stopDaemon()
  await banner.waitFor({ timeout: 15000 })
  await t.startDaemon()
  await banner.waitFor({ state: "hidden", timeout: 30000 })
  const B = await t.page()
  await t.login(B, "admin", ADMIN_PW)
  await t.api(B, "POST", "/api/groups", { name: "after-restart" })
  await A.getByRole("region", { name: "Group after-restart" }).waitFor({ timeout: 15000 })
})
