import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSchedule, seedSession } from "./seed.mjs"

await run("u5-schprompt", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  const PROMPT = "Summarize last week's incident postmortems into a short digest."
  t.db((db) => {
    seedSchedule(db, { id: "sc_digest", workspaceId: wid, userId: me.id, name: "Incident digest", prompt: PROMPT })
    seedSession(db, {
      id: "s_run",
      workspaceId: wid,
      title: "Incident digest",
      is_scheduled: 1,
      schedule_id: "sc_digest",
      schedule_prompt: PROMPT,
      status: "done",
      closed: new Date().toISOString(),
      events: [
        ["plan", "tool_call", { callId: "c1", name: "data_source_search", args: { q: "postmortem" } }],
        ["plan", "tool_result", { callId: "c1", name: "data_source_search", output: "3 matches", isError: false }],
        ["plan", "assistant_msg", { text: "Three incidents last week; all resolved." }],
      ],
    })
  })
  await A.goto(`${t.BASE}/w/${wid}/s/s_run`)
  const conversation = A.getByRole("region", { name: "Conversation" })
  await conversation.getByText("Three incidents last week; all resolved.").waitFor()
  assert(
    (await conversation.getByText(PROMPT).count()) > 0,
    `a scheduled run's transcript starts with the agent's actions and answer but never shows what the run was told to do ("${PROMPT}"); it is only inside the "Details" side sheet. The spec ("displaying immutable sessions.schedule_prompt in the transcript header for scheduled runs") and the mockup show it at the top of the transcript`,
  )
})
