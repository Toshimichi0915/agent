import { run, assert, ADMIN_PW } from "./lib.mjs"
import { seedSchedule } from "./seed.mjs"

await run("u3-ended", 7542, async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)
  t.db((db) =>
    seedSchedule(db, {
      id: "sc_once",
      workspaceId: wid,
      userId: me.id,
      name: "One-off cleanup",
      rrule: "FREQ=DAILY;COUNT=1;BYHOUR=9;BYMINUTE=0",
      dtstart: `${yesterday}T09:00:00`,
      next_fire_at: new Date(Date.now() - 60_000).toISOString(),
      enabled: 1,
    }),
  )
  for (let i = 0; i < 60 && !(await t.api(A, "GET", "/api/snapshot")).body.schedules[0].lastFireAt; i++) await A.waitForTimeout(1000)
  await A.goto(`${t.BASE}/w/${wid}/schedules`)
  const card = A.locator("li", { has: A.getByRole("heading", { name: "One-off cleanup" }) })
  await card.getByText("Last run").waitFor()
  await A.waitForTimeout(500)
  const text = await card.innerText()
  assert(
    !/Turned off/.test(text) || /ended|no more runs|won't run again|last run of its rule/i.test(text),
    `after its last run the server switches a schedule whose repeat rule has ended off; the card then reads "Turned off" / "None while turned off" as if a person had switched it off, and nothing says the rule has ended (turning it back on only fails). Card text:\n${text}`,
  )
})
