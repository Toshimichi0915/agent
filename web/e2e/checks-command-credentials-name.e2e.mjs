import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("r4c-cmd-creds", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  const cred = await t.api(A, "POST", "/api/credentials", {
    scope: "global",
    kind: "env",
    name: "deploy-token",
    description: "",
    confidentiality: "PRIVATE",
    acl: [{ kind: "user", id: me.id }],
    env: [{ key: "DEPLOY_TOKEN", value: "secret" }],
  })
  assert(cred.status === 200, `could not create the credential: ${JSON.stringify(cred)}`)
  assert((await t.api(A, "PUT", `/api/workspaces/${wid}/resources/credential/${cred.body.id}`)).status === 200, "could not turn on the credential")
  await A.goto(`${t.BASE}/w/${wid}/schedules`)
  await A.locator("#main").getByRole("button", { name: "New schedule" }).click()
  const dialog = A.getByRole("dialog")
  await dialog.getByRole("radio", { name: /^Command/ }).click()
  await dialog.getByRole("radio", { name: /^Execution/ }).click()
  const groups = dialog.getByRole("group", { name: "Credentials", exact: true })
  await groups.first().waitFor()
  const same = await groups.count()
  const named = await dialog
    .getByRole("group", { name: /command/i })
    .getByRole("checkbox", { name: /deploy-token/ })
    .count()
  assert(
    named === 1 && same < 2,
    `the command's credentials should be a group named for the command, apart from the run's access; found ${same} groups both named “Credentials” and ${named} checkbox in a command group`,
  )
})
