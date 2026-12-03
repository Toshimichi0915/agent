import { run, assert, ADMIN_PW } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run("r9-notrun", 7856, async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  t.db((db) =>
    seedSession(db, {
      id: "s_stop",
      workspaceId: wid,
      userId: me.id,
      mode: "execution",
      entry_mode: "direct_execution",
      events: [
        ["execution", "user_msg", { text: "Deploy the site", userId: me.id, attachmentIds: [] }],
        ["execution", "tool_call", { callId: "b1", name: "Bash", args: { command: "./deploy.sh --prod" } }],
        ["execution", "tool_result", { callId: "b1", name: "Bash", output: "interrupted", isError: true, synthetic: true }],
        ["execution", "system_notice", { text: "Stopped.", userId: me.id }],
      ],
    }),
  )
  await A.goto(`${t.BASE}/w/${wid}/s/s_stop`)
  const row = A.getByRole("button", { name: /Ran \.\/deploy\.sh --prod/ })
  await row.waitFor()
  const label = (await row.innerText()).replace(/\s+/g, " ").trim()
  await row.click()
  const detail = (await A.locator("#conversation").innerText()).includes("This was stopped before it finished.")
  assert(detail, "control: the expanded row explains that the command was stopped before it finished")
  assert(
    !/Not run$/.test(label),
    `a command the person stopped while it was running is labelled "${label}": "Not run" says nothing happened, but the command had started and may already have changed things (the expanded row itself says "This was stopped before it finished"). Someone who stops a deploy and reads "Not run" may run it again.`,
  )
})
