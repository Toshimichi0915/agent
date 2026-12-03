import { run, assert, ADMIN_PW } from "./lib.mjs"

await run("r12-baddate", 8016, async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  await A.goto(`${t.BASE}/w/${wid}/schedules`)
  await A.getByRole("button", { name: "New schedule" }).click()
  const dialog = A.getByRole("dialog")
  await dialog.getByLabel("Name").fill("Daily digest")
  await dialog.getByLabel("What each run should do").fill("Summarize yesterday's changes.")
  assert((await dialog.getByLabel("Repeats").inputValue()) === "daily", "a new schedule should start on the daily preset")
  const date = dialog.getByLabel("Starting on")
  await date.click()
  for (let i = 0; i < 3; i++) await A.keyboard.press("ArrowLeft")
  await A.keyboard.type("120320266")
  const value = await date.inputValue()
  assert(value === "20266-12-03", `could not type a five-digit year, got ${value}`)
  await A.waitForTimeout(300)
  const preview = await dialog.getByRole("status").innerText()
  const invalidDate = (await date.getAttribute("aria-invalid")) === "true"
  assert(
    !/repeat rule can't be read|Check the rule above/.test(preview) || invalidDate,
    `one extra digit in the start year (${value}) is reported as "${preview}" although the Repeats preset is "Every day" and no rule is shown above; the "Starting on" field is not marked invalid`,
  )
})
