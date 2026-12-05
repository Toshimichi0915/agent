import { ADMIN_PW, assert, run } from "./lib.mjs"

run("review-preset-gone-dialog", async (t) => {
  const A = await t.page()
  A.setDefaultTimeout(10000)
  await t.login(A, "admin", ADMIN_PW)
  await t.api(A, "POST", "/api/admin/providers", { name: "anthropic", api: "anthropic", apiKey: "sk-ant-e2e", baseUrl: "http://127.0.0.1:1" })
  const { id } = (await t.api(A, "POST", "/api/admin/model-presets", { name: "Spare", copyFrom: "default" })).body

  await A.goto(`${t.BASE}/settings/admin/providers`)
  await A.getByRole("button", { name: /^Spare/ }).click()
  await A.getByRole("button", { name: "Edit Agent model in Spare", exact: true }).click()
  await A.getByRole("dialog").waitFor()

  const B = await t.page()
  await t.login(B, "admin", ADMIN_PW)
  assert((await t.api(B, "DELETE", `/api/admin/model-presets/${id}`)).status === 200, "another admin should be able to delete the preset")

  await A.waitForTimeout(1500)
  const alive = await Promise.race([
    A.evaluate(() => document.activeElement?.tagName ?? "none"),
    new Promise((resolve) => setTimeout(() => resolve(null), 5000)),
  ])
  assert(alive !== null, "the page froze after the preset behind the open role dialog was deleted")
  await A.getByRole("dialog").waitFor({ state: "hidden" })
  assert(alive !== "BODY", "focus should land in the page, not on <body>, when the role dialog closes")
})
