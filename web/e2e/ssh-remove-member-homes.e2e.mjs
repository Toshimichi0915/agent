import { mkdirSync, writeFileSync } from "node:fs"

import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("v102-rmhome", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const bob = await t.addUser(A, "bob")
  const group = (await t.api(A, "POST", "/api/groups", { name: "team" })).body.id
  await t.api(A, "PUT", `/api/groups/${group}/members/${bob}`, { isAdmin: false })
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "Team space", ownerKind: "group", ownerId: group })).body.id
  const home = `${t.HOME}/workspaces/.shell_homes/${wid}/${bob}`
  mkdirSync(home, { recursive: true })
  writeFileSync(`${home}/.bash_history`, "make deploy\n")

  await A.goto(`${t.BASE}/settings/admin/groups`)
  await A.getByRole("button", { name: "Remove bob from team" }).click()
  const text = await A.getByRole("alertdialog").innerText()
  assert(
    /home folder/i.test(text),
    `removing bob deletes his SSH home folder on "Team space" for good, so the confirmation should say so, but it reads: ${text}`,
  )
})
