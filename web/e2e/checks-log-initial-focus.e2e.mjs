import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("r5c-log-focus", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  const created = await t.api(A, "POST", `/api/workspaces/${wid}/schedules`, {
    name: "Site up",
    mode: "execution",
    prompt: "Fix it",
    credentialIds: [],
    mcpServerIds: [],
    rrule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0",
    dtstart: "2026-01-01T09:00:00",
    tzid: "UTC",
    enabled: true,
    checkKind: "http",
    checkConfig: { url: "https://example.com/health", method: "GET", expectStatus: [200, 299] },
  })
  assert(created.status < 300, `could not seed the schedule: ${JSON.stringify(created.body)}`)
  await A.goto(`${t.BASE}/w/${wid}/schedules`)
  await A.locator("#main").getByRole("button", { name: "Check log of Site up" }).click()
  const dialog = A.getByRole("dialog")
  await dialog.getByText("No checks yet").waitFor()
  const focused = await A.evaluate(() => document.activeElement?.textContent?.trim())
  assert(
    !/Run full check/.test(focused ?? ""),
    `opening the Check log puts focus on “${focused}”, a button that can start an Execution run, before the reader has seen the log; focus the dialog or its title instead`,
  )
})
