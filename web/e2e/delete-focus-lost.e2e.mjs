import { writeFileSync } from "node:fs"

import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("rv-delfocus", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  for (const f of ["a.txt", "b.txt"]) writeFileSync(`${t.HOME}/workspaces/${wid}/workspace/${f}`, f)
  await A.goto(`${t.BASE}/w/${wid}/files`)
  await A.getByRole("button", { name: "Actions for a.txt" }).click()
  await A.getByRole("menuitem", { name: "Delete" }).click()
  await A.getByRole("alertdialog").getByRole("button", { name: "Delete" }).click()
  await A.getByRole("button", { name: "Actions for a.txt" }).waitFor({ state: "detached" })
  await A.waitForTimeout(500)
  const focused = await A.evaluate(() => document.activeElement?.tagName)
  assert(
    focused !== "BODY",
    "after deleting a row through its actions menu, keyboard focus falls back to <body> (the menu button it returns to was removed), so keyboard and screen-reader users lose their place",
  )
})
