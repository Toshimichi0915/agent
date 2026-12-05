import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("rv-narrow", async (t) => {
  const A = await t.page("light", { width: 380, height: 800 })
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const name = "customer-integration-sandbox-eu-west-1-staging"
  const wid = (await t.api(A, "POST", "/api/workspaces", { name, ownerKind: "user", ownerId: me.id })).body.id
  await A.goto(`${t.BASE}/settings/admin/workspaces`)
  const menu = A.getByRole("button", { name: `Actions for ${name}` })
  await menu.waitFor({ state: "attached" })
  const right = await menu.evaluate((el) => el.getBoundingClientRect().right)
  await A.goto(`${t.BASE}/settings/workspace/${wid}/general`)
  const back = A.getByRole("link", { name: `← Back to ${name}` })
  await back.waitFor()
  const backRight = await back.evaluate((el) => el.getBoundingClientRect().right)
  assert(
    right <= 380,
    `at 380 px the Admin → Workspaces table doesn't wrap long names, so each row's actions button sits off-screen at x=${Math.round(right)} and is only reachable by scrolling the table sideways`,
  )
  assert(
    backRight <= 380,
    `at 380 px the "← Back to ${name}" button in workspace settings doesn't wrap and runs off-screen (right edge at x=${Math.round(backRight)}), making the whole page scroll sideways`,
  )
})
