import { ADMIN_PW, assert, run, USER_PW } from "./lib.mjs"

await run("eligibility-unknown-group", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const alice = await t.addUser(A, "alice")
  const bob = await t.addUser(A, "bob")
  const G = (await t.api(A, "POST", "/api/groups", { name: "platform" })).body.id
  const H = (await t.api(A, "POST", "/api/groups", { name: "secops" })).body.id
  await t.api(A, "PUT", `/api/groups/${G}/members/${alice}`, { isAdmin: true })
  await t.api(A, "PUT", `/api/groups/${G}/members/${bob}`, { isAdmin: false })
  const W = (await t.api(A, "POST", "/api/workspaces", { name: "platform-api", ownerKind: "group", ownerId: G })).body.id
  await t.api(A, "POST", "/api/workspaces", { name: "alice-ws", ownerKind: "user", ownerId: alice })
  const c = await t.api(A, "POST", "/api/credentials", {
    scope: "global",
    kind: "env",
    name: "aws-dev",
    description: "",
    confidentiality: "PRIVATE",
    acl: [
      { kind: "user", id: alice },
      { kind: "group", id: H },
    ],
    targetDomains: [],
    env: [{ key: "AWS_KEY", value: "x", secret: true }],
  })
  assert(c.status === 200, `seed credential ${JSON.stringify(c)}`)

  const B = await t.page()
  await t.login(B, "alice", USER_PW)
  await B.goto(`${t.BASE}/settings/workspace/${W}/resources`)
  const sw = B.getByLabel("Use aws-dev on this workspace")
  await sw.waitFor()
  const enabled = await sw.isEnabled()
  const note = await B.getByText(/Can't be enabled/).count()
  let serverSays = ""
  if (enabled) {
    await sw.click()
    const t2 = B.locator("li[data-swipe-direction]").last()
    await t2.waitFor()
    serverSays = (await t2.innerText()).replace(/\n/g, " ")
  }
  assert(
    !enabled || note > 0,
    `alice sees the "aws-dev" switch enabled with no "Can't be enabled" note on a workspace where bob is not on its access list (perms.ts aclCovers treats the invisible group "secops" as covering everyone); clicking it fails on the server: "${serverSays}"`,
  )
})
