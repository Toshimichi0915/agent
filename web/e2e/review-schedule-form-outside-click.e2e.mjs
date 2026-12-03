import { run, assert, ADMIN_PW } from "./lib.mjs"

await run("r17-outclk", 8256, async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  await A.goto(`${t.BASE}/w/${wid}/schedules`)
  const prompt = "Every Monday, read the incident channel export in reports/incidents/, group last week's incidents by service, and write a summary with links to reports/weekly.md. Keep it under one page."
  await A.getByRole("button", { name: "New schedule" }).click()
  const dialog = A.getByRole("dialog")
  await dialog.getByLabel("Name").fill("Weekly incident summary")
  await dialog.getByLabel("What each run should do").fill(prompt)
  await dialog.getByLabel("Repeats").selectOption("weekly")
  await A.mouse.click(40, 600)
  await A.waitForTimeout(400)
  const open = await dialog.isVisible()
  let kept = ""
  if (!open) {
    await A.getByRole("button", { name: "New schedule" }).click()
    kept = await dialog.getByLabel("What each run should do").inputValue()
  }
  assert(
    open || kept === prompt,
    `one stray click on the dimmed page beside the "New schedule" dialog (the overlay is only 10% dark, so the page still looks live) closes it without asking and throws the whole form away: reopened, the prompt is ${JSON.stringify(kept)}. The sign-in dialog already ignores outside clicks for this reason.`,
  )
})
