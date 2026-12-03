import { run, assert, ADMIN_PW } from "./lib.mjs"

await run("rv-inviteid", 7527, async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const code = (await t.api(A, "POST", "/api/invites", { role: "member", days: 7 })).body.code
  const { id } = (await t.api(A, "GET", "/api/snapshot")).body.enrollCodes[0]
  await A.goto(`${t.BASE}/settings/admin/invites`)
  const row = A.getByRole("listitem").filter({ hasText: id })
  await row.waitFor()
  const text = await row.innerText()
  const p = await t.page()
  await p.goto(`${t.BASE}/login`)
  const tried = await t.api(p, "POST", "/api/auth/enroll", { code: id, username: "carol", password: "a long password 1" })
  assert(
    /\bID\b|reference/i.test(text),
    `the invite list shows "${id}" in monospace as the row's title with no label, which reads like the invite code ("${code}"); an admin who re-sends it gives the person a value that does not work (enroll answers ${tried.status})`,
  )
})
