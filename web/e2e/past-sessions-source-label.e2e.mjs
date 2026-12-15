import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSchedule, seedSession } from "./seed.mjs"

await run("r21-logsrc", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  const logs = t.db((db) => db.prepare("SELECT id FROM data_sources WHERE owner_workspace_id = ?").get(wid).id)
  t.db((db) => {
    seedSchedule(db, { id: "sc_rep", workspaceId: wid, userId: me.id, name: "Weekly report" })
    seedSession(db, {
      id: "s_run",
      workspaceId: wid,
      title: "Weekly report",
      status: "done",
      is_scheduled: 1,
      schedule_id: "sc_rep",
      schedule_prompt: "Write the weekly report.",
      closed: new Date().toISOString(),
      events: [["plan", "assistant_msg", { text: "The report is in reports/weekly.md." }]],
    })
    seedSession(db, {
      id: "s_search",
      workspaceId: wid,
      userId: me.id,
      title: "What did we do last week?",
      events: [
        ["plan", "user_msg", { text: "What did we do last week?", userId: me.id, attachmentIds: [] }],
        ["plan", "tool_call", { callId: "c1", name: "data_source_search", args: { q: "last week" } }],
        ["plan", "tool_result", { callId: "c1", name: "data_source_search", output: "2 results", isError: false }],
        ["plan", "assistant_msg", { text: "Two sessions ran last week." }],
      ],
      accesses: [{ source_kind: "data_source", source_ref: logs, confidentiality: "PRIVATE", integrity: "TAINTED" }],
    })
  })
  const sources = async () => {
    await A.getByRole("button", { name: "Details" }).click()
    const sheet = A.getByRole("dialog")
    const block = sheet.locator("section", { has: A.getByRole("heading", { name: "Private or untrusted content read" }) })
    await block.waitFor()
    const text = (await block.locator("ul").innerText()).replace(/\s+/g, " ").trim()
    await A.keyboard.press("Escape")
    await sheet.waitFor({ state: "hidden" })
    return text
  }
  await A.goto(`${t.BASE}/w/${wid}/s/s_run`)
  await A.getByRole("button", { name: "Follow up" }).click()
  await A.waitForURL((u) => !u.pathname.endsWith("/s_run"))
  await A.locator("#conversation pre").first().waitFor()
  const followUp = await sources()
  await A.goto(`${t.BASE}/w/${wid}/s/s_search`)
  await A.getByText("Two sessions ran last week.").waitFor()
  const searched = await sources()
  const bad = (s) => /\(removed\)|workspace-logs:/.test(s)
  assert(
    !bad(followUp) && !bad(searched),
    `the workspace's own record of past sessions (called "Past sessions" in Workspace settings) is listed under "Private or untrusted content read" as an unreadable name. In a session opened with "Follow up" from a scheduled run, every one of which reads it, it is "${followUp}" — as if a deleted data source had been read (the same list appears on the plan card as "What the agent read while planning"). In a session where the agent searched past sessions it is "${searched}", an internal name.`,
  )
})
