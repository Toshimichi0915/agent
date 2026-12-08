import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("r23-glraise", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  const day = new Date().toISOString().slice(0, 10)

  assert((await t.api(A, "PUT", "/api/admin/paused", { paused: true })).status === 200, "could not pause hortus")
  await A.goto(`${t.BASE}/w/${wid}/new`)
  const paused = (
    await A.getByText(/hortus is paused/)
      .first()
      .innerText()
  ).replace(/\s+/g, " ")
  await t.api(A, "PUT", "/api/admin/paused", { paused: false })

  t.db((db) => db.prepare("INSERT INTO usage_daily (day, bucket, tokens, usd) VALUES (?, 'global', 0, 1000)").run(day))
  await A.goto(`${t.BASE}/w/${wid}/new`)
  const notice = A.getByText(/Today's spending limit for this server has been reached/).first()
  await notice.waitFor()
  const said = (await notice.innerText()).replace(/\s+/g, " ")
  const links = await A.locator("#main").getByRole("link").allInnerTexts()

  const adminLinks = []
  await A.goto(`${t.BASE}/settings/admin/users`)
  await A.getByRole("navigation").first().waitFor()
  for (const text of await A.getByRole("link").allInnerTexts()) adminLinks.push(text.trim())

  assert(
    /hortusd\.json|hortus |settings|admin panel/i.test(said) || links.some((l) => /limit|settings/i.test(l)),
    `signed in as the System Admin, the new-session page says "${said}" — but nothing in the Console raises the server-wide daily limit (the Admin panel has ${JSON.stringify(adminLinks.filter((l) => l && l.length < 30))}; there is no limits page, and the hortus CLI has no command for it either), so the person the notice names is left without a way to act. For a pause, the same notice tells a System Admin exactly what to do: "${paused}".`,
  )
})
