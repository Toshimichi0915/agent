import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("u2-nsmode", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  const composer = A.getByLabel("Message to hortus")
  await A.goto(`${t.BASE}/w/${wid}/new`)
  await A.getByRole("heading", { name: "What should hortus work on?" }).waitFor()
  await A.getByRole("button", { name: /How to start/ }).click()
  await A.getByRole("menuitemradio", { name: /Start working/ }).click()
  await A.getByRole("button", { name: "How to start: Start working" }).waitFor()
  await composer.fill("Bump the lodash version and open a PR.")
  await A.getByRole("link", { name: "Files" }).click()
  await A.waitForURL(/files/)
  await A.getByRole("link", { name: /New session/ })
    .first()
    .click()
  await A.getByRole("heading", { name: "What should hortus work on?" }).waitFor()
  const text = await composer.inputValue()
  const how = await A.getByRole("button", { name: /How to start/ }).getAttribute("aria-label")
  assert(text === "Bump the lodash version and open a PR.", `the draft text itself should be kept, got "${text}"`)
  assert(
    how === "How to start: Start working",
    `after leaving the new-session page and coming back, the typed task is restored but the start mode silently went back to "Plan first" (button reads "${how}"), so pressing Enter starts a different kind of session than the one the person set up`,
  )
})
