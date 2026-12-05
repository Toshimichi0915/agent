import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("rv-enrollsigned", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const code = (await t.api(A, "POST", "/api/invites", { role: "member", days: 7 })).body.code
  await A.goto(`${t.BASE}/enroll?code=${code}`)
  await A.waitForTimeout(1000)
  const path = new URL(A.url()).pathname
  const explained = await A.getByText(/signed in as|sign out to/i).count()
  assert(
    path === "/enroll" || explained > 0,
    `opening an invite link while signed in silently redirects to ${path}; nothing says the invite wasn't used or that you have to sign out first`,
  )
})
