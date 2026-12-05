import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("u5-unattach", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const gid = (await t.api(A, "POST", "/api/groups", { name: "team" })).body.id
  await t.api(A, "PUT", `/api/groups/${gid}/members/${me.id}`, { isAdmin: true })
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "team-ws", ownerKind: "group", ownerId: gid })).body.id

  await A.goto(`${t.BASE}/w/${wid}/new`)
  await A.getByLabel("Files to attach").setInputFiles({ name: "salaries-2026.csv", mimeType: "text/csv", buffer: Buffer.from("name,salary\nalice,100\n") })
  const remove = A.getByRole("button", { name: "Remove attachment salaries-2026.csv" })
  await remove.waitFor()
  await remove.click()
  await remove.waitFor({ state: "hidden" })
  await A.waitForTimeout(1000)
  const told = await A.locator("#main")
    .getByText(/upload|stays|kept|Files/i)
    .count()
  const kept = (await t.api(A, "GET", "/api/snapshot")).body.uploads.filter((u) => u.filename === "salaries-2026.csv")
  assert(
    kept.length === 0 || told > 0,
    `a file attached by mistake and then removed with "Remove attachment" disappears from the composer but stays in the workspace's uploads (${kept.length} copy left), where every member of the group workspace and every later session can see and read it; nothing on the page says so`,
  )
})
