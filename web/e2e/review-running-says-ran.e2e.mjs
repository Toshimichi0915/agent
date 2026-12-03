import { run, assert, ADMIN_PW } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run("r19-runran", 8350, async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  t.db((db) =>
    seedSession(db, {
      id: "s_run",
      workspaceId: wid,
      userId: me.id,
      mode: "execution",
      entry_mode: "direct_execution",
      status: "running",
      minutesAgo: 0,
      events: [
        ["execution", "user_msg", { text: "Install, then test", userId: me.id, attachmentIds: [] }],
        ["execution", "tool_call", { callId: "c1", name: "Bash", args: { command: "npm install" } }],
        ["execution", "tool_call", { callId: "c2", name: "Bash", args: { command: "npm test" } }],
      ],
    }),
  )
  await A.goto(`${t.BASE}/w/${wid}/s/s_run`)
  const list = A.locator("#conversation").getByRole("list", { name: "What the agent did" })
  const running = list.getByRole("button", { name: /npm install/ })
  const queued = list.getByRole("button", { name: /npm test/ })
  await running.getByRole("img", { name: "In progress" }).waitFor()
  const now = (await running.innerText()).replace(/\s+/g, " ").trim()
  const next = (await queued.innerText()).replace(/\s+/g, " ").trim()
  assert(/^Will run\b/.test(next), `control: the queued call should read in the future tense, got "${next}"`)
  assert(
    !/^Ran\b/.test(now),
    `while "npm install" is still running (spinner, no result yet) its row reads "${now}", directly above "${next}". Since round 18 a call still to come reads "Will run …" and one that never ran reads "Tried to run …", so the past-tense "Ran npm install" now reads as finished — and the person is left wondering why "npm test" is still waiting. The mockup writes the running call in the present ("Running npm install"); something like "Running npm install" / "Reading …" would match the three other tenses.`,
  )
})
