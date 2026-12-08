import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("r3c-card-mode", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  const body = {
    name: "Health",
    mode: "script",
    prompt: "",
    credentialIds: [],
    mcpServerIds: [],
    rrule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0",
    dtstart: "2026-01-01T09:00:00",
    tzid: "UTC",
    maxRuntimeMin: 30,
    enabled: true,
    checkKind: "http",
    checkConfig: { url: "http://site.invalid/health", method: "GET", expectStatus: [200, 299] },
  }
  assert((await t.api(A, "POST", `/api/workspaces/${wid}/schedules`, body)).status < 300, "could not seed the schedule")
  const id = (await t.api(A, "GET", "/api/snapshot")).body.schedules[0].id
  const check = await t.api(A, "POST", `/api/workspaces/${wid}/schedules/${id}/check`, { dryRun: false })
  assert(check.body?.run?.status === "triggered", `the full check should notify the admins, got ${JSON.stringify(check.body)}`)
  const changed = await t.api(A, "PUT", `/api/workspaces/${wid}/schedules/${id}`, { ...body, mode: "plan", prompt: "Find out why the site is down." })
  assert(changed.status < 300, `could not switch the schedule to Plan: ${JSON.stringify(changed.body)}`)
  await A.goto(`${t.BASE}/w/${wid}/schedules`)
  const card = A.locator("#main li", { has: A.getByRole("heading", { name: "Health" }) })
  const pill = card.getByText(/^Problem found/)
  await pill.waitFor()
  const text = `${await pill.innerText()} ${await pill.getAttribute("title")}`
  assert(
    !/run started|started a run/i.test(text),
    `the card's last check, which only notified the admins, is shown as having started a run once the schedule is switched from Notify only to Plan: ${JSON.stringify(text)}`,
  )
})
