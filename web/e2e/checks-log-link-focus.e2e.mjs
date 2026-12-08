import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("rc-log-focus", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  const created = await t.api(A, "POST", `/api/workspaces/${wid}/schedules`, {
    name: "Health",
    mode: "script",
    credentialIds: [],
    mcpServerIds: [],
    rrule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0",
    dtstart: "2026-01-01T09:00:00",
    tzid: "UTC",
    checkKind: "http",
    checkConfig: { url: "http://site.invalid/health", method: "GET", expectStatus: [200, 299] },
  })
  assert(created.status < 300, `could not seed the schedule: ${JSON.stringify(created.body)}`)
  const id = (await t.api(A, "GET", "/api/snapshot")).body.schedules[0].id
  await A.goto(`${t.BASE}/w/${wid}/schedules?log=${id}`)
  const dialog = A.getByRole("dialog")
  await dialog.getByRole("heading", { name: "Check log: Health" }).waitFor()
  await A.keyboard.press("Escape")
  await dialog.waitFor({ state: "hidden" })
  await A.waitForTimeout(200)
  const focused = await A.evaluate(() => {
    const el = document.activeElement
    return el === document.body || !el ? "body" : `${el.tagName} ${el.getAttribute("aria-label") ?? el.textContent?.slice(0, 40)}`
  })
  assert(
    focused !== "body",
    "closing a Check log opened from a link (a notification or the transcript's ?log= link) leaves keyboard focus on the page body instead of the schedule's Check log button",
  )
})
