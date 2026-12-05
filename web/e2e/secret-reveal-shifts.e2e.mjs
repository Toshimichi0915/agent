import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("secret-reveal-shifts", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  await A.goto(`${t.BASE}/settings/credentials`)
  await A.getByRole("button", { name: "New credential" }).click()
  const d = A.getByRole("dialog")
  await d.getByLabel("Name 1").fill("PUBLIC_HINT")
  await d.getByLabel("Value for PUBLIC_HINT").fill("not-really-secret")
  await d.getByRole("button", { name: "Add variable" }).click()
  await d.getByLabel("Name 2").fill("GH_TOKEN")
  await d.getByLabel("Value for GH_TOKEN").fill("ghp_do_not_show")
  await d.getByRole("button", { name: "Show value" }).first().click()
  const before = await d.getByLabel("Value for GH_TOKEN").getAttribute("type")
  assert(before === "password", "precondition: GH_TOKEN hidden")
  await d.getByRole("button", { name: "Remove PUBLIC_HINT" }).click()
  const after = await d.getByLabel("Value for GH_TOKEN").getAttribute("type")
  assert(
    after === "password",
    `after removing the first row (whose value the user had revealed), the GH_TOKEN secret is now shown in clear text (input type=${after}): KeyValueEditor rows use key={index}, so SecretInput's "show" state moves to the next row`,
  )
})
