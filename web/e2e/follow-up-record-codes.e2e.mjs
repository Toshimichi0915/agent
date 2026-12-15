import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSchedule, seedSession } from "./seed.mjs"

await run("r14-furec", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  await t.stopDaemon()
  t.db((db) => {
    seedSchedule(db, { id: "sc_rep", workspaceId: wid, userId: me.id, name: "Weekly report" })
    seedSession(db, {
      id: "s_run",
      workspaceId: wid,
      userId: null,
      title: "Weekly report",
      status: "running",
      is_scheduled: 1,
      schedule_id: "sc_rep",
      schedule_prompt: "Summarize last week's incidents from the incident data source.",
      events: [
        ["plan", "tool_call", { callId: "c1", name: "data_source_search", args: { q: "incidents last week" } }],
        ["plan", "tool_result", { callId: "c1", name: "data_source_search", output: "3 results", isError: false }],
        ["plan", "tool_call", { callId: "c2", name: "browser_navigate", args: { url: "https://status.example.com" } }],
      ],
    })
  })
  await t.startDaemon()
  await A.goto(`${t.BASE}/w/${wid}/s/s_run`)
  await A.getByText("This scheduled run failed because hortus restarted while it was running.").waitFor()
  await A.getByRole("button", { name: "Follow up" }).click()
  await A.waitForURL((u) => !u.pathname.endsWith("/s_run"))
  const record = A.locator("#conversation pre").first()
  await record.waitFor()
  const text = await record.innerText()
  const leaks = ["daemon_restarted", "data_source_search", "browser_navigate"].filter((s) => text.includes(s))
  assert(
    !leaks.length,
    `the follow-up of a failed scheduled run opens with a "Record of the scheduled run" written in internal names (${leaks.join(", ")}) although the run's own page says "failed because hortus restarted while it was running" and "Searched data sources for …":\n${text}`,
  )
})
