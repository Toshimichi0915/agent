import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("r22-dst", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  t.db((db) =>
    db.prepare("INSERT INTO usage_daily (day, bucket, tokens, usd) VALUES (?, ?, 0, 1000)").run(new Date().toISOString().slice(0, 10), `workspace:${wid}`),
  )

  const context = await A.context()
    .browser()
    .newContext({ timezoneId: "Europe/Berlin", locale: "en-GB", viewport: { width: 1360, height: 900 } })
  const B = await context.newPage()
  B.on("pageerror", (e) => t.errors.push(`pageerror: ${e.message}`))
  await B.clock.install({ time: new Date("2026-07-15T10:00:00Z") })
  await t.login(B, "admin", ADMIN_PW)
  await B.goto(`${t.BASE}/w/${wid}/new`)
  const callout = B.getByText(/Today's spending limit for this workspace has been reached/)
  await callout.waitFor()
  const text = await callout.innerText()
  const local = await B.evaluate(() => new Date(Date.UTC(2026, 6, 16, 0, 0)).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }))
  assert(
    text.includes(`(${local} your time)`),
    `in Berlin in July (summer time, UTC+2) the "New sessions can't start right now" notice reads "${text}". The limit resets at 00:00 UTC, which is ${local} local time in summer — the notice states the winter offset (1 hour early), so a person told they can continue at that time finds it still blocked for another hour. Same text on the session page above the composer. format.ts resetTime() converts a fixed 1 January date instead of the next midnight UTC.`,
  )
})
