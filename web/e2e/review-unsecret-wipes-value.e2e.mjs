import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("rv-unsecret", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  await t.api(A, "POST", "/api/credentials", {
    scope: `user:${me.id}`,
    kind: "env",
    name: "aws",
    description: "",
    confidentiality: "PRIVATE",
    acl: [{ kind: "user", id: me.id }],
    env: [{ key: "AWS_REGION", value: "eu-west-1", secret: true }],
  })
  await A.goto(`${t.BASE}/settings/credentials`)
  await A.getByRole("button", { name: "Actions for aws" }).click()
  await A.getByRole("menuitem", { name: "Edit" }).click()
  const dialog = A.getByRole("dialog")
  await dialog.getByText("leave a value empty to keep it", { exact: false }).waitFor()
  await dialog.getByRole("switch", { name: "Treat AWS_REGION as secret" }).click()
  await dialog.getByRole("button", { name: "Save changes" }).click()
  await A.waitForTimeout(1000)
  const stillOpen = await dialog.isVisible()
  const env = (await t.api(A, "GET", "/api/snapshot")).body.credentials[0].env
  assert(
    stillOpen || env[0].value !== "",
    `turning "Secret" off on a stored value and leaving the value empty (as the hint "leave a value empty to keep it" suggests) saves without a warning and replaces the stored value with an empty string: ${JSON.stringify(env)}`,
  )
})
