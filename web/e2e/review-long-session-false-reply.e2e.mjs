import { run, assert, ADMIN_PW } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run("r25-announce", 8670, async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "long", ownerKind: "user", ownerId: me.id })).body.id
  const events = []
  for (let i = 1; i <= 260; i++) {
    events.push(["plan", "user_msg", { text: `Question ${i}`, userId: me.id, attachmentIds: [] }])
    events.push(["plan", "tool_call", { callId: `c${i}`, name: "Read", args: { path: `/workspace/f${i}.ts` } }])
    events.push(["plan", "tool_result", { callId: `c${i}`, name: "Read", output: `contents ${i}`, isError: false }])
    events.push(["plan", "assistant_msg", { text: `Answer number ${i}.` }])
  }
  t.db((db) => seedSession(db, { id: "s_long", workspaceId: wid, userId: me.id, title: "Long research", events, minutesAgo: 120 }))

  await A.goto(`${t.BASE}/w/${wid}/s/s_long`)
  await A.locator(".md").getByText("Answer number 260.").waitFor()
  await A.waitForTimeout(1000)
  const live = (await A.locator("#main p[role=status][aria-live=polite]").innerText()).trim()
  assert(
    live === "",
    `nothing happened in this session for two hours, yet opening it makes the screen reader announce "${live}": the transcript arrives in pages of 500 events, and the live region treats every later page as new activity`,
  )
})
