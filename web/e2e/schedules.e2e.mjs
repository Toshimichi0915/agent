import { say } from "./fake-model.mjs"
import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run(
  "ss-sched",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "schedules-e2e", ownerKind: "user", ownerId: me.id })).body.id
    const schedules = async () => (await t.api(A, "GET", "/api/snapshot")).body.schedules
    const zone = await A.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone)
    const main = A.locator("#main")
    const dialog = A.getByRole("dialog")
    const card = (name) => main.locator("li", { has: A.getByRole("heading", { name }) })
    const rowMenu = async (name, item) => {
      await A.getByRole("button", { name: `Actions for ${name}` }).click()
      await A.getByRole("menuitem", { name: item }).click()
    }

    await A.goto(`${t.BASE}/w/${wid}`)
    await A.getByRole("link", { name: "Schedules" }).click()
    await main.getByText("No schedules yet").waitFor()
    await main.getByRole("button", { name: "New schedule" }).click()
    assert((await dialog.getByLabel("Time zone").inputValue()) === zone, "the time zone should default to the browser's")
    assert(await dialog.getByRole("button", { name: "Create schedule" }).isDisabled(), "an empty schedule should not be submittable")
    await dialog.getByLabel("Name").fill("Dependency report")
    await dialog.getByLabel("What each run should do").fill("List outdated dependencies.")
    await dialog.getByLabel("Repeats").selectOption("weekly")
    await dialog.getByText("Thu", { exact: true }).click()
    await dialog.getByLabel("At", { exact: true }).fill("09:30")
    await dialog.getByText(/Every week on Monday and Thursday at 9:30 AM/).waitFor()
    await dialog.getByText(/Next runs: \w/).waitFor()
    await dialog.getByRole("button", { name: "Create schedule" }).click()
    await dialog.waitFor({ state: "hidden" })
    const report = card("Dependency report")
    await report.getByText(/Every week on Monday and Thursday at 9:30 AM/).waitFor()
    await report.getByText("Not yet").waitFor()
    let [saved] = await schedules()
    assert(
      saved.rrule === "FREQ=WEEKLY;BYDAY=MO,TH;BYHOUR=9;BYMINUTE=30" && saved.tzid === zone && /^\d{4}-\d\d-\d\dT09:30:00$/.test(saved.dtstart),
      `unexpected schedule ${JSON.stringify(saved)}`,
    )

    const toggle = report.getByRole("switch")
    await toggle.click()
    await report.getByText("Turned off", { exact: true }).waitFor()
    await report.getByText("None while turned off").waitFor()
    await toggle.click()
    await report.getByText("Turned off", { exact: true }).waitFor({ state: "hidden" })

    await rowMenu("Dependency report", "Edit")
    assert((await dialog.getByLabel("Repeats").inputValue()) === "weekly", "the weekly preset should be recognised when editing")
    await dialog.getByLabel("Repeats").selectOption("custom")
    await dialog.getByLabel("Rule").fill("FREQ=MINUTELY")
    await dialog.getByRole("button", { name: "Save changes" }).click()
    await dialog.getByRole("alert").getByText("Schedules without a check can run at most once every 5 minutes.").waitFor()
    await dialog.getByLabel("Rule").fill("FREQ=HOURLY;INTERVAL=2;BYMINUTE=15")
    await dialog.getByRole("button", { name: "Save changes" }).click()
    await dialog.waitFor({ state: "hidden" })
    await report.getByText(/Every 2 hours at minute 15/i).waitFor()
    await rowMenu("Dependency report", "Edit")
    assert((await dialog.getByLabel("Repeats").inputValue()) === "hourly", "the hourly preset should be recognised when editing")
    assert(
      (await dialog.getByLabel("Every (hours)").inputValue()) === "2" && (await dialog.getByLabel("At minute").inputValue()) === "15",
      "the hourly fields were not restored",
    )
    await dialog.getByRole("button", { name: "Cancel" }).click()
    await dialog.waitFor({ state: "hidden" })
    ;[saved] = await schedules()

    t.model.push({
      tools: [
        {
          name: "request_schedule",
          input: {
            name: "Nightly report",
            prompt: "Write the nightly report.",
            mode: "plan",
            rrule: "FREQ=DAILY;BYHOUR=2;BYMINUTE=0",
            dtstart: "2026-12-04T02:00:00",
            tzid: "UTC",
            max_runtime_min: 20,
          },
        },
      ],
    })
    await A.goto(`${t.BASE}/w/${wid}/new`)
    const composer = A.getByLabel("Message to hortus")
    await composer.fill("Set up a nightly report")
    await composer.press("Enter")
    const request = main.locator("section", { has: A.getByRole("heading", { name: "Schedule request" }) })
    await request.getByText("Nightly report", { exact: true }).waitFor({ timeout: 60000 })
    await request.getByText(/Every day at 2 AM/).waitFor()
    await request.getByText(/^\w{3}, \w{3} \d+, 02:00 AM · /).waitFor()
    await request.getByText("20 minutes per run").waitFor()
    await A.goto(`${t.BASE}/inbox`)
    await main
      .locator("section", { hasText: "Waiting for a decision" })
      .getByRole("link", { name: /Schedule request/ })
      .click()
    await request.getByLabel("What each run is told to do").fill("Write the nightly report and keep it under one page.")
    t.model.push(say("The nightly report is scheduled."))
    await request.getByRole("button", { name: "Approve schedule" }).click()
    await A.locator(".md").getByText("The nightly report is scheduled.").waitFor({ timeout: 60000 })
    await A.goto(`${t.BASE}/w/${wid}/schedules`)
    await card("Nightly report").getByText("Write the nightly report and keep it under one page.").waitFor()
    await card("Nightly report").getByText("up to 20 min per run").waitFor()

    t.db((db) => {
      seedSession(db, {
        id: "s_run",
        workspaceId: wid,
        title: "Dependency report",
        status: "done",
        is_scheduled: 1,
        schedule_id: saved.id,
        schedule_prompt: "List outdated dependencies.",
        closed: new Date().toISOString(),
        events: [["plan", "assistant_msg", { text: "Two dependencies are outdated." }]],
      })
      db.prepare("UPDATE schedules SET last_fire_at = ?, last_skip_at = ?, last_skip_reason = ? WHERE id = ?").run(
        new Date().toISOString(),
        new Date().toISOString(),
        "the previous run is still going",
        saved.id,
      )
    })
    await A.reload()
    await report.getByText(/Skipped .+: the previous run is still going/).waitFor()
    await report.getByText("Finished", { exact: true }).waitFor()
    await A.getByRole("navigation", { name: /Sessions in/ })
      .getByRole("img", { name: "Scheduled run" })
      .waitFor()
    await report.getByRole("link", { name: /ago|just now/ }).click()
    await A.waitForURL(/\/s\/s_run$/)
    await main.getByText("This scheduled run finished.").waitFor()
    await main.getByText("Scheduled", { exact: true }).waitFor()
    assert((await composer.count()) === 0, "a scheduled run should not offer a composer")
    await main.getByRole("button", { name: "Follow up" }).click()
    await A.waitForURL((url) => /\/s\//.test(url.pathname) && !url.pathname.endsWith("s_run"))
    await main.getByRole("heading", { level: 1, name: "Follow-up: Dependency report" }).waitFor()
    await main.getByText(/Record of the\s+scheduled run\s+this session follows up on/).waitFor()
    await main.getByRole("link", { name: "scheduled run" }).waitFor()
    assert(await composer.isEnabled(), "a follow-up session should accept a message")

    await A.goto(`${t.BASE}/w/${wid}/schedules`)
    await rowMenu("Dependency report", "Delete")
    await A.getByRole("alertdialog").getByRole("button", { name: "Delete schedule" }).click()
    await report.waitFor({ state: "hidden" })
    assert((await schedules()).length === 1, "the schedule was not deleted")
  },
  { model: true, vm: true },
)
