import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("sch-checks", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "checks", ownerKind: "user", ownerId: me.id })).body.id
  const schedules = async () => (await t.api(A, "GET", "/api/snapshot")).body.schedules
  const main = A.locator("#main")
  const dialog = A.getByRole("dialog")
  const target = "http://site.invalid/health"

  await A.goto(`${t.BASE}/w/${wid}/schedules`)
  await main.getByRole("button", { name: "New schedule" }).click()
  await dialog.getByLabel("Name").fill("Site up")
  assert((await dialog.getByRole("radio", { name: /Notify only/ }).count()) === 0, "Notify only should be offered only with a check")
  await dialog.getByRole("radio", { name: /^Web address/ }).click()
  await dialog.getByText("Still needed to create the schedule: the address to check and what each run should do.").waitFor()
  await dialog.getByLabel("Address to check").fill("ftp://example.com")
  await dialog.getByText("Type an address that starts with http:// or https://.").waitFor()
  assert(await dialog.getByRole("button", { name: "Create schedule" }).isDisabled(), "a bad address should block saving")
  await dialog.getByLabel("Address to check").fill(target)
  await dialog.getByRole("radio", { name: /Notify only/ }).click()
  assert((await dialog.getByLabel("What each run should do").count()) === 0, "Notify only schedules have no prompt")
  assert((await dialog.getByLabel("Time limit per run (minutes)").count()) === 0, "Notify only schedules have no run time limit")
  await dialog.getByLabel("Repeats").selectOption("minutes")
  assert((await dialog.getByLabel("Every (minutes)").inputValue()) === "1", "with a check the interval should start at the 1 minute minimum")
  await dialog.getByText(/Next checks: \w/).waitFor()
  await dialog.getByRole("radio", { name: /^No check/ }).click()
  await dialog.getByText("Without a check, a schedule can run at most once every 5 minutes.").waitFor()
  assert(await dialog.getByRole("radio", { name: /^Plan/ }).isChecked(), "removing the check should switch Notify only back to Plan")
  await dialog.getByRole("radio", { name: /^Web address/ }).click()
  await dialog.getByRole("radio", { name: /Notify only/ }).click()
  await dialog.getByLabel("Repeats").selectOption("daily")
  await dialog.getByLabel("Act after this many failed checks in a row").fill("2")
  await dialog.getByRole("radio", { name: /Act once, until the check passes again/ }).click()
  await dialog.getByRole("button", { name: "Create schedule" }).click()
  await dialog.waitFor({ state: "hidden" })

  const [saved] = await schedules()
  assert(
    saved.mode === "script" &&
      saved.checkKind === "http" &&
      saved.checkConfig?.url === target &&
      saved.rrule === "FREQ=DAILY;BYHOUR=9;BYMINUTE=0" &&
      saved.triggerAfterFailures === 2 &&
      saved.retriggerPolicy === "on_transition" &&
      !saved.prompt,
    `unexpected schedule ${JSON.stringify(saved)}`,
  )
  const card = main.locator("li", { has: A.getByRole("heading", { name: "Site up" }) })
  await card.getByText("Notify only", { exact: true }).waitFor()
  await card.getByText(`Checks that GET ${target} answers 200 to 299`).waitFor()
  await card.getByText("When the check finds a problem, the Workspace Admins get a notification. The AI never runs.").waitFor()

  const test = card.getByRole("button", { name: "Test check of Site up" })
  await test.click()
  await A.getByText(/^The test found a problem: .+\. A test never starts anything\.$/).waitFor({ timeout: 30000 })
  const after = (await schedules())[0]
  assert(after.lastCheckAt === null && after.consecutiveFailures === 0, `a test should not change the schedule, got ${JSON.stringify(after)}`)

  const log = card.getByRole("button", { name: "Check log of Site up" })
  await log.click()
  await dialog.getByRole("heading", { name: "Check log: Site up" }).waitFor()
  await A.waitForURL(/\?log=/)
  const rows = dialog.getByRole("list", { name: "Checks, newest first" }).getByRole("listitem")
  await rows.first().getByText("Problem found", { exact: true }).waitFor()
  await rows.first().getByText("Test", { exact: true }).waitFor()
  await rows
    .first()
    .getByText(/^Found a problem · .*site\.invalid/)
    .waitFor()
  await A.keyboard.press("Escape")
  await dialog.waitFor({ state: "hidden" })
  assert(await log.evaluate((el) => el === document.activeElement), "closing the check log should return focus to its button")
  assert(!new URL(A.url()).searchParams.has("log"), "closing the check log should drop it from the address")

  const fullCheck = async () => {
    await A.getByRole("button", { name: "Actions for Site up" }).click()
    await A.getByRole("menuitem", { name: "Run full check now" }).click()
    await A.getByRole("alertdialog").getByRole("button", { name: "Run check" }).click()
  }
  await fullCheck()
  await card.getByText("Problem found, waiting", { exact: true }).waitFor({ timeout: 30000 })
  await card.getByText("0 of 20 times allowed").waitFor()
  await fullCheck()
  await card.getByText("Problem found, acted", { exact: true }).waitFor({ timeout: 30000 })
  await card.getByText("found a problem 2 times in a row").waitFor()
  await card.getByText("1 of 20 times allowed").waitFor()
  const full = (await schedules())[0]
  assert(full.lastCheckStatus === "triggered" && full.lastTriggerAt, `the second failed check should notify, got ${JSON.stringify(full)}`)
  await A.goto(`${t.BASE}/inbox`)
  await main.getByText("Schedule check needs attention", { exact: true }).waitFor()
  await main
    .getByRole("listitem")
    .filter({ hasText: "Schedule check needs attention" })
    .getByText(/^checks · /)
    .waitFor()

  await A.goto(`${t.BASE}/w/${wid}/schedules?log=${saved.id}`)
  await dialog.getByRole("heading", { name: "Check log: Site up" }).waitFor()
  await rows.first().getByText("Run by hand", { exact: true }).waitFor()
  await rows.first().getByText("Problem found, admins notified", { exact: true }).waitFor()
  assert((await rows.count()) === 3, `the check log should list the test and both full checks, got ${await rows.count()}`)
  await A.setViewportSize({ width: 380, height: 760 })
  assert(await A.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "the check log should fit a 380 px screen")
  await A.keyboard.press("Escape")

  await A.getByRole("button", { name: "Actions for Site up" }).click()
  await A.getByRole("menuitem", { name: "Edit" }).click()
  await dialog.getByRole("heading", { name: "Edit schedule" }).waitFor()
  assert(await dialog.getByRole("radio", { name: /Notify only/ }).isChecked(), "editing should keep Notify only")
  assert((await dialog.getByLabel("Address to check").inputValue()) === target, "editing should show the saved address")
  assert(await A.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "the schedule form should fit a 380 px screen")
  await dialog.getByRole("button", { name: "Cancel" }).click()
})
