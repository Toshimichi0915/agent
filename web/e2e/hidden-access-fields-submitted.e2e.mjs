import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("hidden-access-fields", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const g = await t.api(A, "POST", "/api/groups", { name: "platform" })
  await A.goto(`${t.BASE}/settings/admin/credentials`)
  await A.getByRole("button", { name: "New credential" }).click()
  const d = A.getByRole("dialog")
  await d.getByLabel("Name", { exact: true }).fill("team-token")
  await d.getByLabel("Name 1").fill("TOKEN")
  await d.getByLabel("Value for TOKEN").fill("s3cret")
  await d.getByLabel("Public").click()
  await d.getByLabel("Owner").selectOption({ label: "Group · platform" })
  const visible = await d.getByText("Who can use it").count()
  assert(visible === 0, "precondition: access fields hidden for group scope")
  await d.getByRole("button", { name: "Create credential" }).click()
  await d.waitFor({ state: "hidden" })
  const snap = await t.api(A, "GET", "/api/snapshot")
  const c = snap.body.credentials.find((x) => x.name === "team-token")
  assert(
    c.confidentiality === "PRIVATE",
    `group credential was saved as ${c.confidentiality} with acl ${JSON.stringify(c.acl)}: the "Public" choice made while Owner was Global stayed in hidden state and was submitted after switching Owner to a group (the UI showed no access fields, and the Team page promises group credentials are "always private to the group")`,
  )
})
