import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSchedule, seedSession } from "./seed.mjs"

await run("ss-rule", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  await A.goto(`${t.BASE}/w/${wid}/schedules`)
  await A.getByRole("button", { name: "New schedule" }).click()
  const dialog = A.getByRole("dialog")
  await dialog.getByLabel("Name").fill("Weekly")
  await dialog.getByLabel("What each run should do").fill("Write the report.")
  await dialog.getByRole("radio", { name: /Execution/ }).click()
  await dialog.getByText("You can turn them on in Workspace settings, under Data & access.").waitFor()
  await dialog.getByRole("radio", { name: /Plan/ }).click()
  await dialog.getByLabel("Repeats").selectOption("custom")
  const rule = dialog.getByLabel("Rule")
  const preview = dialog.getByRole("status")
  const submit = dialog.getByRole("button", { name: "Create schedule" })

  for (const typo of ["FREQ=WEEKLY;BYDAY=MON", "FREQ=WEE", "nonsense"]) {
    await rule.fill(typo)
    await preview.getByText(/can't be read/).waitFor()
    assert(!/has ended/.test(await preview.innerText()), `"${typo}" should not be called ended, got: ${await preview.innerText()}`)
    assert((await rule.getAttribute("aria-invalid")) === "true", `"${typo}" should mark the Rule field invalid`)
    assert(await submit.isDisabled(), `"${typo}" should block submit`)
  }

  await rule.fill("FREQ=DAILY;UNTIL=20200101T000000Z")
  await preview.getByText(/No runs left: the repeat rule has ended/).waitFor()
  assert((await rule.getAttribute("aria-invalid")) !== "true", "an ended rule is readable, so the field should not be invalid")

  await rule.fill("FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30")
  await preview.getByText("No runs: the repeat rule never matches a date. Check the rule and the start date.").waitFor()
  await rule.fill("FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30;COUNT=3")
  await preview.getByText(/No runs left: the repeat rule has ended/).waitFor()

  await rule.fill("")
  await preview.getByText("Type a repeat rule.").waitFor()
  assert((await rule.getAttribute("aria-invalid")) !== "true", "an empty rule keeps its own message")

  const date = dialog.getByLabel("Starting on")
  const good = await date.inputValue()
  const typeYear = async (year) => {
    await date.click()
    for (let i = 0; i < 3; i++) await A.keyboard.press("ArrowLeft")
    await A.keyboard.type(`${good.slice(5, 7)}${good.slice(8, 10)}${year}`)
  }
  for (const preset of ["custom", "daily"]) {
    await dialog.getByLabel("Repeats").selectOption(preset)
    if (preset === "custom") await rule.fill("FREQ=WEEKLY;BYDAY=MO")
    await typeYear("20266")
    await preview.getByText("Type a start date with a four-digit year.").waitFor()
    assert((await date.getAttribute("aria-invalid")) === "true", `${preset}: a five-digit year should mark the date invalid`)
    assert(preset !== "custom" || (await rule.getAttribute("aria-invalid")) !== "true", "a bad date should not blame a readable rule")
    assert(await submit.isDisabled(), `${preset}: a bad date should block submit`)
    await date.fill(good)
    await preview.getByText(/Next runs:/).waitFor()
    assert((await date.getAttribute("aria-invalid")) !== "true" && (await submit.isEnabled()), `${preset}: a fixed date should clear the error`)
  }
  await dialog.getByLabel("Repeats").selectOption("custom")

  await rule.fill("FREQ=WEEKLY;BYDAY=MO,TH;BYHOUR=9;BYMINUTE=30")
  await preview.getByText(/Every week on Monday/).waitFor()
  assert((await rule.getAttribute("aria-invalid")) !== "true" && (await submit.isEnabled()), "a valid rule should preview and be submittable")
  const runs = (await preview.getByText(/Next runs:/).innerText()).split(" · ").length
  assert(runs === 5, `the preview should list the next 5 runs, got ${runs}`)
  await submit.click()
  await dialog.waitFor({ state: "hidden" })
  const saved = (await t.api(A, "GET", "/api/snapshot")).body.schedules[0]
  assert(saved.rrule === "FREQ=WEEKLY;BYDAY=MO,TH;BYHOUR=9;BYMINUTE=30", `the valid rule should save, got ${JSON.stringify(saved?.rrule)}`)

  const card = A.locator("li", { hasText: "Weekly" }).first()
  const listed = (await card.locator("dt", { hasText: "Next runs" }).locator("xpath=following-sibling::dd[1]").innerText()).split(" · ").length
  assert(listed === 5, `the schedule card should list the next 5 runs, got ${listed}`)
  t.db((db) =>
    seedSchedule(db, { id: "sch_half", workspaceId: wid, userId: me.id, name: "Half past", rrule: "FREQ=DAILY;BYHOUR=9", dtstart: "2026-01-01T09:30:00" }),
  )
  await t.api(A, "POST", `/api/workspaces/${wid}/schedules`, {
    name: "Poke",
    prompt: "Poke.",
    mode: "plan",
    credentialIds: [],
    mcpServerIds: [],
    rrule: "FREQ=DAILY;BYHOUR=1;BYMINUTE=0",
    dtstart: "2026-01-01T01:00:00",
    tzid: "UTC",
    maxRuntimeMin: 30,
    enabled: false,
  })
  await A.getByRole("button", { name: "Actions for Half past" }).click()
  await A.getByRole("menuitem", { name: "Edit" }).click()
  await dialog.getByRole("heading", { name: "Edit schedule" }).waitFor()
  assert(
    (await dialog.getByLabel("At", { exact: true }).inputValue()) === "09:30",
    `a rule without a minute should take it from the start time, got ${await dialog.getByLabel("At", { exact: true }).inputValue()}`,
  )
  await dialog.getByLabel("Name").fill("Half past nine")
  await dialog.getByRole("button", { name: "Save changes" }).click()
  await dialog.waitFor({ state: "hidden" })
  const half = (await t.api(A, "GET", "/api/snapshot")).body.schedules.find((x) => x.id === "sch_half")
  assert(
    half.upcoming.length > 0 && half.upcoming.every((iso) => new Date(iso).getUTCMinutes() === 30 && new Date(iso).getUTCHours() === 9),
    `saving should keep the runs at 09:30, got ${JSON.stringify(half.upcoming)} for ${half.rrule}`,
  )

  let body = null
  A.on("request", (request) => {
    if (request.method() === "PUT" && /\/schedules\//.test(request.url())) body = request.postDataJSON()
  })
  await card.getByRole("switch").click()
  await A.getByText("Schedule turned off").first().waitFor()
  assert(
    Object.keys(body).sort().join() ===
      "checkCommand,checkConfig,checkCredentialIds,checkCwd,checkDataSourceId,checkKind,checkTimeoutS,checkWebSiteId,cooldownMin,credentialIds,dtstart,enabled,maxRuntimeMin,maxTriggersPerDay,mcpServerIds,mode,name,prompt,retriggerPolicy,rrule,triggerAfterFailures,tzid" &&
      body.enabled === false,
    `the toggle should send only the schedule's own fields, got ${JSON.stringify(body)}`,
  )
  await card.getByRole("switch").click()
  await A.getByText("Schedule turned on").first().waitFor()

  t.db((db) => {
    seedSession(db, {
      id: "s_run",
      workspaceId: wid,
      userId: null,
      status: "done",
      is_scheduled: 1,
      schedule_id: saved.id,
      schedule_prompt: "Write the report.",
      events: [["plan", "user_msg", { text: "Write the report.", userId: null, attachmentIds: [] }]],
    })
    const schedule = {
      name: "Nightly",
      prompt: "Write the nightly report.",
      mode: "plan",
      rrule: "FREQ=DAILY;BYHOUR=2;BYMINUTE=0",
      dtstart: "2026-12-04T02:00:00",
      tzid: "UTC",
      maxRuntimeMin: 20,
      fromMode: "plan",
      upcoming: [],
    }
    seedSession(db, {
      id: "s_ask",
      workspaceId: wid,
      userId: me.id,
      status: "awaiting_approval",
      events: [
        ["plan", "user_msg", { text: "Schedule it", userId: me.id, attachmentIds: [] }],
        ["plan", "tool_call", { callId: "r1", name: "request_schedule", args: { name: "Nightly" } }],
      ],
      approval: { kind: "schedule_register", payload: { callId: "r1", credentialIds: [], mcpServerIds: [], schedule } },
    })
  })
  await t.api(A, "PATCH", "/api/sessions/s_ask", { title: "Ask" })
  await card.getByRole("link", { name: /^Last run, / }).waitFor()
  const instructions = card.getByRole("group", { name: "What each run of Weekly should do" })
  assert((await instructions.getAttribute("tabindex")) === "0", "the instructions box should be reachable with the keyboard")

  await A.goto(`${t.BASE}/w/${wid}/s/s_ask`)
  const request = A.locator("[data-pending-approval]")
  const approve = request.getByRole("button", { name: "Approve schedule" })
  const told = request.getByLabel("What each run is told to do")
  await approve.waitFor()
  assert(await approve.isEnabled(), "a schedule request with instructions should be approvable")
  await told.fill("  ")
  await request.getByText("Write what each run should do.").waitFor()
  assert((await approve.isDisabled()) && (await told.getAttribute("aria-invalid")) === "true", "empty instructions should block approving the schedule")
  await told.fill("x".repeat(33 * 1024))
  await request.getByText(/33\.0 KB of 32 KB\. Shorten it\./).waitFor()
  assert(await approve.isDisabled(), "instructions over 32 KB should block approving the schedule")
  await told.fill("Write the nightly report.")
  await request.getByText(/Under 1 KB of 32 KB/).waitFor()
  assert(await approve.isEnabled(), "fixed instructions should be approvable again")

  await A.goto(`${t.BASE}/w/${wid}/schedules`)
  await card.waitFor()
  t.db((db) => {
    seedSchedule(db, { id: "sch_act", workspaceId: wid, userId: me.id, name: "Active one", last_fire_at: new Date(Date.now() - 3600_000).toISOString() })
    seedSession(db, {
      id: "s_act",
      workspaceId: wid,
      userId: null,
      status: "queued",
      is_scheduled: 1,
      schedule_id: "sch_act",
      schedule_prompt: "Summarize.",
      minutesAgo: 60,
      events: [["plan", "user_msg", { text: "Summarize.", userId: null, attachmentIds: [] }]],
    })
    db.prepare("UPDATE schedules SET active_session_id = 's_act' WHERE id = 'sch_act'").run()
    seedSchedule(db, { id: "sch_doom", workspaceId: wid, userId: me.id, name: "Doomed" })
    seedSession(db, {
      id: "s_doom",
      workspaceId: wid,
      userId: null,
      status: "running",
      is_scheduled: 1,
      schedule_id: "sch_doom",
      schedule_prompt: "Summarize.",
      events: [["plan", "user_msg", { text: "Summarize.", userId: null, attachmentIds: [] }]],
    })
    db.prepare("UPDATE schedules SET active_session_id = 's_doom' WHERE id = 'sch_doom'").run()
  })
  const active = A.locator("#main li", { has: A.getByRole("heading", { name: "Active one" }) })
  const row = async (status) => {
    t.db((db) => db.prepare("UPDATE sessions SET status = ? WHERE id = 's_act'").run(status))
    await t.api(A, "PATCH", "/api/sessions/s_ask", { title: `Ask ${status}` })
    await A.waitForTimeout(600)
    return (await active.locator("dl").innerText()).replace(/\s+/g, " ")
  }
  for (const [status, badge] of [
    ["queued", "Queued"],
    ["running", "Working"],
  ]) {
    const text = await row(status)
    assert(
      new RegExp(`Running now Open the run in progress ${badge}`).test(text) && !/decision/.test(text) && /Last run Not yet/.test(text),
      `${status}: got: ${text}`,
    )
  }
  t.db((db) =>
    db
      .prepare("INSERT INTO approvals (id, session_id, status, created, kind, payload) VALUES ('a_s_act', 's_act', 'pending', ?, 'plan_to_execution', ?)")
      .run(new Date().toISOString(), JSON.stringify({ callId: "p1", planMd: "## Plan\n1. Do it.", credentialIds: [], mcpServerIds: [] })),
  )
  const waiting = await row("awaiting_approval")
  assert(
    waiting.includes("Waiting Open the run to decide Needs approval Waiting for a decision. No later run starts until someone decides.") &&
      !/Running now/.test(waiting) &&
      /Last run Not yet/.test(waiting),
    `awaiting approval: got: ${waiting}`,
  )
  assert(
    (await active.getByRole("link", { name: "Open the run to decide" }).getAttribute("href")).endsWith("/s/s_act"),
    "the waiting line should link to the run",
  )
  const foot = async (status) => {
    t.db((db) => db.prepare("UPDATE sessions SET status = ? WHERE id = 's_act'").run(status))
    await A.goto(`${t.BASE}/w/${wid}/s/s_act`)
    await A.locator("#conversation").waitFor()
    await A.waitForTimeout(400)
    return {
      text: (await A.locator("#main > div").last().innerText()).replace(/\s+/g, " ").trim(),
      aborts: await A.locator("#main").getByRole("button", { name: "Abort run" }).count(),
    }
  }
  assert(
    JSON.stringify(await foot("awaiting_approval")) === JSON.stringify({ text: "The agent is waiting for a decision on the request above.", aborts: 1 }),
    `a scheduled run waiting for approval: ${JSON.stringify(await foot("awaiting_approval"))}`,
  )
  assert(
    (await A.locator("section[data-pending-approval]").getByRole("button", { name: "Abort run" }).count()) === 1,
    "the card should keep its Abort run button",
  )
  const going = await foot("running")
  assert(
    going.text.startsWith("Scheduled runs work on their own, so you can't reply here.") && going.aborts >= 1,
    `a scheduled run in progress: ${JSON.stringify(going)}`,
  )
  t.db((db) => db.prepare("UPDATE sessions SET status = 'awaiting_approval' WHERE id = 's_act'").run())
  await A.goto(`${t.BASE}/w/${wid}/schedules`)
  await active.waitFor()
  t.db((db) => db.prepare("UPDATE schedules SET active_session_id = NULL WHERE id = 'sch_act'").run())
  const ended = await row("done")
  assert(!/Running now|Waiting/.test(ended) && /Last run \d+ h ago Finished/.test(ended), `an ended run should be the last run again, got: ${ended}`)
  await active.getByRole("link", { name: /^Last run, / }).waitFor()

  await A.getByRole("button", { name: "Actions for Doomed" }).click()
  await A.getByRole("menuitem", { name: "Delete" }).click()
  const sure = A.getByRole("alertdialog")
  await sure.getByText("Delete “Doomed” while a run is in progress?").waitFor()
  await sure.getByText(/also stops the run that is going on/).waitFor()
  await sure.getByRole("button", { name: "Stop run and delete" }).click()
  await A.getByText("Schedule deleted").first().waitFor()
  await A.waitForTimeout(500)
  assert((await A.getByRole("alertdialog").count()) === 0, "deleting a schedule with a run in progress should ask only once")
  const after = (await t.api(A, "GET", "/api/snapshot")).body
  assert(
    !after.schedules.some((x) => x.id === "sch_doom") && after.sessions.find((x) => x.id === "s_doom").status === "aborted",
    `the schedule should be gone and its run aborted, got ${after.sessions.find((x) => x.id === "s_doom")?.status}`,
  )
  await A.goto(`${t.BASE}/w/${wid}/s/s_run`)
  await A.locator("#main")
    .getByText("A follow-up starts a new Plan session that begins with a summary of this run. If you already have one open, the button takes you back to it.")
    .waitFor()
  await A.getByRole("button", { name: "Details" }).click()
  await A.getByRole("dialog")
    .getByText("A scheduled run ends as failed when any limit is reached. A Workspace Admin can add budget while it runs; its time limit can't be changed.")
    .waitFor()
  await A.goto(`${t.BASE}/w/${wid}/schedules`)
  await card.waitFor()
  t.db((db) =>
    seedSession(db, {
      id: "s_older",
      workspaceId: wid,
      userId: null,
      title: "A scheduled run with a rather long name that cannot fit",
      status: "done",
      is_scheduled: 1,
      schedule_id: saved.id,
      schedule_prompt: "Write the report.",
      minutesAgo: 3 * 1440,
      events: [["plan", "user_msg", { text: "Write the report.", userId: null, attachmentIds: [] }]],
    }),
  )
  await t.api(A, "PATCH", "/api/sessions/s_ask", { title: "Asked by a person" })
  const nav = A.getByRole("navigation", { name: "Sessions in ws" })
  const times = await A.evaluate(() => {
    const at = (minutes) => new Date(Date.now() - minutes * 60_000)
    return {
      today: /\d\d:\d\d/.exec(at(5).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }))[0].slice(0, 2),
      older: at(3 * 1440).toLocaleDateString(undefined, { month: "short", day: "numeric" }),
    }
  })
  const older = nav.getByRole("link", { name: /rather long name/ })
  await older.waitFor()
  const label = async (link) => (await link.innerText()).replace(/\s+/g, " ").trim()
  assert(
    /s_run · \d\d:\d\d/.test(await label(nav.getByRole("link", { name: /s_run/ }))) &&
      !(await label(nav.getByRole("link", { name: /s_run/ }))).includes(times.older),
    `a run from today should show its clock time only, got ${await label(nav.getByRole("link", { name: /s_run/ }))}`,
  )
  assert((await label(older)).includes(`· ${times.older}`), `an older run should show its date and time, got ${await label(older)}`)
  assert(!(await label(nav.getByRole("link", { name: /Asked by a person/ }))).includes("·"), "a person's own session should stay as it is")
  await A.keyboard.press("Control+k")
  const found = A.getByRole("dialog").getByRole("option", { name: /rather long name/ })
  await found.waitFor()
  assert((await label(found)).includes(`· ${times.older}`), `the search palette should show the run's time too, got ${await label(found)}`)
  await A.keyboard.press("Control+k")
  await A.getByRole("dialog").waitFor({ state: "detached" })
  const fits = (link) =>
    link.evaluate((el) => {
      const time = el.lastElementChild.getBoundingClientRect()
      const box = el.getBoundingClientRect()
      const title = el.querySelector("span.truncate")
      return {
        timeInside: time.right <= box.right + 1 && time.width > 0,
        truncated: title.scrollWidth > title.clientWidth,
        page: document.documentElement.scrollWidth <= innerWidth,
      }
    })
  assert(
    JSON.stringify(await fits(older)) === JSON.stringify({ timeInside: true, truncated: true, page: true }),
    `desktop sidebar: the title should truncate and the time stay visible, got ${JSON.stringify(await fits(older))}`,
  )

  await A.setViewportSize({ width: 380, height: 800 })
  await A.waitForTimeout(300)
  await A.getByRole("button", { name: "New schedule" }).click()
  const at = await dialog
    .getByLabel("At", { exact: true })
    .evaluate((el) => ({ width: Math.round(el.getBoundingClientRect().width), clipped: el.scrollWidth > el.clientWidth }))
  console.log(`"At" field at 380 px: ${JSON.stringify(at)}`)
  assert(!at.clipped, "the time field should show its whole value at 380 px")
  await dialog.getByLabel("Repeats").selectOption("weekly")
  const days = () =>
    dialog
      .getByRole("group", { name: "On" })
      .locator("label")
      .evaluateAll((labels) => {
        const ctx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })
        const luminance = (color, under = [255, 255, 255]) => {
          ctx.clearRect(0, 0, 1, 1)
          ctx.fillStyle = color
          ctx.fillRect(0, 0, 1, 1)
          const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data
          const [R, G, B] = [r, g, b]
            .map((v, i) => (v * a + under[i] * (255 - a)) / 255 / 255)
            .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
          return 0.2126 * R + 0.7152 * G + 0.0722 * B
        }
        const ratio = (a, b) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
        const page = luminance(getComputedStyle(labels[0].closest("[role=dialog]")).backgroundColor)
        const chip = (label) => {
          const style = getComputedStyle(label)
          const fill = style.backgroundColor === "rgba(0, 0, 0, 0)" ? page : luminance(style.backgroundColor)
          return { on: label.querySelector("input").checked, fill, text: ratio(fill, luminance(style.color)) }
        }
        const chips = labels.map(chip)
        const on = chips.find((c) => c.on)
        const off = chips.find((c) => !c.on)
        return { text: Math.min(...chips.map((c) => c.text)), apart: ratio(on.fill, off.fill) }
      })
  for (const scheme of ["light", "dark"]) {
    await A.emulateMedia({ colorScheme: scheme })
    await A.waitForTimeout(200)
    const seen = await days()
    console.log(`weekdays, ${scheme}: ${JSON.stringify(seen)}`)
    assert(
      seen.text >= 4.5 && seen.apart >= 3,
      `${scheme}: a selected weekday should stand apart from an unselected one and stay readable, got ${JSON.stringify(seen)}`,
    )
  }
  await A.emulateMedia({ colorScheme: "light" })
  await dialog.getByRole("button", { name: "Cancel" }).click()
  await dialog.waitFor({ state: "hidden" })
  await A.getByRole("button", { name: "Toggle Sidebar" }).first().click()
  const sheet = A.getByRole("dialog").getByRole("link", { name: /rather long name/ })
  await sheet.waitFor()
  assert(
    JSON.stringify(await fits(sheet)) === JSON.stringify({ timeInside: true, truncated: true, page: true }),
    `380 px sidebar: the title should truncate and the time stay visible, got ${JSON.stringify(await fits(sheet))}`,
  )
  const narrow = await card.evaluate((el) => ({
    height: Math.round(el.getBoundingClientRect().height),
    overflow: document.documentElement.scrollWidth > innerWidth,
    runs: Math.round(el.querySelector("dd").getBoundingClientRect().height),
  }))
  console.log(`schedule card at 380 px: ${JSON.stringify(narrow)}`)
  assert(!narrow.overflow, "the schedule card should not overflow at 380 px")
})
