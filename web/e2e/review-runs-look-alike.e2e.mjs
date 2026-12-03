import { run, assert, ADMIN_PW } from "./lib.mjs"
import { seedSchedule, seedSession } from "./seed.mjs"

await run("r16-alike", 8228, async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  t.db((db) => {
    seedSchedule(db, { id: "sc_hour", workspaceId: wid, userId: me.id, name: "Check the error log", rrule: "FREQ=HOURLY;BYMINUTE=0" })
    for (let i = 1; i <= 8; i++) {
      seedSession(db, {
        id: `s_run${i}`,
        workspaceId: wid,
        userId: null,
        schedule_id: "sc_hour",
        is_scheduled: 1,
        schedule_prompt: "Read the error log and summarize new errors.",
        status: i === 3 ? "failed" : "done",
        error: i === 3 ? "max_runtime" : null,
        title: "Check the error log",
        minutesAgo: i * 60,
        events: [["plan", "assistant_msg", { text: i === 3 ? "Still reading…" : `Run ${i}: no new errors.` }]],
      })
    }
  })
  await A.goto(`${t.BASE}/w/${wid}`)
  const nav = A.getByRole("navigation", { name: "Sessions in ws" })
  await nav.getByRole("link").first().waitFor()
  const names = await nav.getByRole("link").evaluateAll((links) => links.map((a) => a.textContent.replace(/\s+/g, " ").trim()))
  const finished = names.filter((n) => n.startsWith("Finished"))
  assert(finished.length === 7, `control: expected 7 finished runs in the sidebar, got ${JSON.stringify(names)}`)
  assert(
    new Set(finished).size === finished.length,
    `an hourly schedule's runs all appear in the sidebar under the same name with no time, so "the run from 3 hours ago" cannot be told apart from the others without opening each one (the schedule card links only the last run): ${JSON.stringify(names)}`,
  )
})
