import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedNotification, seedSession } from "./seed.mjs"

await run("ss-escape", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  t.db((db) => {
    for (const id of ["s_one", "s_two"])
      seedSession(db, {
        id,
        workspaceId: wid,
        userId: me.id,
        status: "running",
        events: [["plan", "user_msg", { text: `Task ${id}`, userId: me.id, attachmentIds: [] }]],
      })
    seedSession(db, {
      id: "s_idle",
      workspaceId: wid,
      userId: me.id,
      events: [["plan", "user_msg", { text: "Task s_idle", userId: me.id, attachmentIds: [] }]],
    })
  })
  const composing = (target) =>
    target.evaluate((el) =>
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 229, isComposing: true, bubbles: true, cancelable: true })),
    )
  const focused = () => A.evaluate(() => document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.textContent?.trim())
  const survives = async (surface, target, what, opener) => {
    await composing(target)
    await A.waitForTimeout(300)
    assert(await surface.isVisible(), `${what}: Escape during text composition should not close it`)
    await A.keyboard.press("Escape")
    await surface.waitFor({ state: "detached" })
    await A.waitForTimeout(200)
    assert(opener.test(await focused()), `${what}: Escape should still close it and return focus, got ${await focused()}`)
  }

  await A.goto(`${t.BASE}/w/${wid}/schedules`)
  await A.getByRole("button", { name: "New schedule" }).click()
  await survives(A.getByRole("dialog"), A.getByRole("dialog").getByLabel("What each run should do"), "schedule form", /New schedule/)

  const outside = async (what) => {
    await A.mouse.click(40, 600)
    await A.waitForTimeout(400)
    assert(await A.getByRole("dialog").isVisible(), `${what}: a click beside a form dialog should not close it`)
  }
  await A.getByRole("button", { name: "New schedule" }).click()
  await A.getByRole("dialog").getByLabel("Name").fill("Kept")
  await outside("schedule form")
  assert((await A.getByRole("dialog").getByLabel("Name").inputValue()) === "Kept", "the form should keep what was typed")
  await A.getByRole("dialog").getByRole("button", { name: "Close" }).click()
  await A.getByRole("dialog").waitFor({ state: "detached" })
  await A.getByRole("button", { name: "New schedule" }).click()
  await A.getByRole("dialog").getByRole("button", { name: "Cancel" }).click()
  await A.getByRole("dialog").waitFor({ state: "detached" })
  assert((await A.getByRole("link", { name: "Schedules" }).getAttribute("aria-current")) === "page", "the current page should be marked in the sidebar")

  await A.goto(`${t.BASE}/w/${wid}/s/s_idle`)
  await A.getByRole("button", { name: "Start working without a plan" }).click()
  await A.getByRole("dialog").getByRole("heading", { name: "Start working without a plan" }).waitFor()
  await A.getByRole("dialog")
    .getByText("Nothing is selected by default. When a session has access to something, its risky actions get an automatic safety check before they run.")
    .waitFor()
  await outside("start working dialog")
  await A.keyboard.press("Escape")
  await A.getByRole("dialog").waitFor({ state: "detached" })

  await A.goto(`${t.BASE}/w/${wid}/s/s_one`)
  await A.getByText("Task s_one").waitFor()
  const current = await A.getByRole("navigation", { name: /Sessions in/ })
    .getByRole("link")
    .evaluateAll((links) => links.filter((a) => a.getAttribute("aria-current") === "page").map((a) => a.getAttribute("href")))
  assert(current.length === 1 && current[0].endsWith("/s/s_one"), `only the open session should be marked current, got ${JSON.stringify(current)}`)
  await A.getByRole("button", { name: "Session actions" }).click()
  await A.getByRole("menuitem", { name: "Rename" }).click()
  await survives(A.getByRole("dialog"), A.getByRole("dialog").getByLabel("Title"), "rename dialog", /Session actions/)

  await A.getByRole("button", { name: "Details" }).click()
  await survives(A.getByRole("dialog"), A.getByRole("dialog"), "details sheet", /Details/)

  await A.getByRole("button", { name: "Session actions" }).click()
  await A.getByRole("menuitem", { name: /Abort session/ }).click()
  await survives(A.getByRole("alertdialog"), A.getByRole("alertdialog"), "confirmation", /Session actions/)

  await A.keyboard.press("Control+k")
  const palette = A.getByRole("dialog")
  await palette.getByRole("combobox").fill("たすく")
  await composing(palette.getByRole("combobox"))
  await A.waitForTimeout(300)
  assert(await palette.isVisible(), "search: Escape during text composition should not close it")
  await A.keyboard.press("Escape")
  await palette.waitFor({ state: "detached" })

  const unread = async () => (await t.api(A, "GET", "/api/snapshot")).body.notifications.filter((n) => !n.read).length
  const notify = async (id) => {
    t.db((db) =>
      seedNotification(db, {
        workspace_id: wid,
        user_id: me.id,
        session_id: id,
        event_type: "plan_approval_needed",
        title: `About ${id}`,
        console_url: `/w/${wid}/s/${id}`,
      }),
    )
    await t.api(A, "PATCH", `/api/sessions/${id}`, { title: `${id} poke` })
  }
  await notify("s_one")
  await A.waitForFunction(async () => (await (await fetch("/api/snapshot")).json()).notifications.every((n) => n.read), null, { timeout: 5000 })

  const hidden = await A.context().newPage()
  await hidden.addInitScript(() => {
    window.shown = "hidden"
    Object.defineProperty(document, "visibilityState", { get: () => window.shown })
  })
  await hidden.goto(`${t.BASE}/w/${wid}/s/s_two`)
  await hidden.getByText("Task s_two").waitFor()
  await notify("s_two")
  await A.waitForTimeout(2000)
  assert((await unread()) === 1, `a session in a background tab should leave its notification unread, got ${await unread()} unread`)
  await hidden.evaluate(() => {
    window.shown = "visible"
    document.dispatchEvent(new Event("visibilitychange"))
  })
  await A.waitForFunction(async () => (await (await fetch("/api/snapshot")).json()).notifications.every((n) => n.read), null, { timeout: 5000 })
})
