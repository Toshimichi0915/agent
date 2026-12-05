import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run("r16-notran", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  t.db((db) =>
    seedSession(db, {
      id: "s_skip",
      workspaceId: wid,
      userId: me.id,
      mode: "execution",
      entry_mode: "direct_execution",
      events: [
        ["execution", "user_msg", { text: "Clean the build folder and deploy", userId: me.id, attachmentIds: [] }],
        ["execution", "tool_call", { callId: "b1", name: "Bash", args: { command: "rm -rf dist && ./deploy.sh --prod" } }],
        ["execution", "tool_result", { callId: "b1", name: "Bash", output: "skipped: turn paused for approval/classifier", isError: true, synthetic: true }],
        [
          "execution",
          "system_notice",
          {
            text: "The safety check could not run, so the agent stopped before acting: the AI provider is overloaded or unavailable right now. Try again in a minute.",
          },
        ],
      ],
    }),
  )
  await A.goto(`${t.BASE}/w/${wid}/s/s_skip`)
  const row = A.locator("#conversation").getByRole("button", { name: /deploy\.sh/ })
  await row.waitFor()
  const label = (await row.innerText()).replace(/\s+/g, " ").trim()
  assert(/Not run$/.test(label), `control: the row should say the command was not run: ${label}`)
  assert(
    !/^Ran\b/.test(label),
    `a command that was never run (the safety check could not run, so the agent stopped before acting) is listed as "${label}": the row starts with "Ran" and ends with "Not run", so a person skimming the transcript after an outage reads that "rm -rf dist && ./deploy.sh --prod" ran. A blocked call in the same list already reads "Tried to run …".`,
  )
})
