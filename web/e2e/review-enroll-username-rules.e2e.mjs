import { run, assert, ADMIN_PW } from "./lib.mjs"

await run("rv-enrollhint", 7528, async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const code = (await t.api(A, "POST", "/api/invites", { role: "member", days: 7 })).body.code
  const P = await t.page()
  await P.goto(`${t.BASE}/enroll?code=${code}`)
  const user = P.getByLabel("Username")
  const hinted = await user.evaluate((el) => !!el.getAttribute("aria-describedby") || /lowercase/i.test(el.closest("div")?.textContent ?? ""))
  await user.fill("Bob Smith")
  await P.getByLabel("Password", { exact: true }).fill("a long password 1")
  await P.getByLabel("Confirm password").fill("a long password 1")
  await P.getByRole("button", { name: "Create account" }).click()
  await P.getByRole("alert").waitFor()
  const invalid = await user.getAttribute("aria-invalid")
  assert(hinted, "the enroll form doesn't say which usernames are allowed (2–32 lowercase letters, digits, - or _) until the server rejects the first attempt")
  assert(invalid === "true", "after a rejected username the error isn't tied to the field (no aria-invalid / aria-describedby), unlike the sign-in form")
})
