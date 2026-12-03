import { run, assert, ADMIN_PW } from "./lib.mjs"

await run("rv-lastadmin", 7533, async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const bob = await t.addUser(A, "bob")
  const gid = (await t.api(A, "POST", "/api/groups", { name: "team" })).body.id
  await t.api(A, "PUT", `/api/groups/${gid}/members/${bob}`, { isAdmin: true })
  await t.api(A, "POST", "/api/workspaces", { name: "shared", ownerKind: "group", ownerId: gid })
  await A.goto(`${t.BASE}/settings/admin/groups`)
  await A.getByRole("button", { name: "Remove bob from team" }).click()
  const text = await A.getByRole("alertdialog").innerText()
  assert(
    /admin/i.test(text),
    `removing the group's only admin asks "${text.split("\n")[0]}" without the warning shown when you untick their Admin box (that scheduled runs will be blocked and nobody can manage the workspaces); the same applies to disabling that user`,
  )
})
