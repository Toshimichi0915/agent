import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run("u4-showall", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  const log = Array.from({ length: 900 }, (_, i) => `test ${i} passed in ${i % 97} ms`).join("\n")
  t.db((db) =>
    seedSession(db, {
      id: "s_log",
      workspaceId: wid,
      userId: me.id,
      title: "Tests",
      mode: "execution",
      events: [
        ["execution", "user_msg", { text: "Run the tests", userId: me.id, attachmentIds: [] }],
        ["execution", "tool_call", { callId: "c1", name: "Bash", args: { command: "npm test" } }],
        ["execution", "tool_result", { callId: "c1", name: "Bash", output: log, isError: false }],
        ["execution", "assistant_msg", { text: "All tests passed." }],
      ],
    }),
  )
  await A.goto(`${t.BASE}/w/${wid}/s/s_log`)
  await A.getByRole("button", { name: /Ran npm test/ }).press("Enter")
  const more = A.getByRole("button", { name: /^Show all \d+k characters$/ })
  await more.press("Enter")
  await more.waitFor({ state: "detached" })
  await A.waitForTimeout(300)
  const where = await A.evaluate(() => (document.activeElement === document.body ? "the page body" : document.activeElement?.outerHTML.slice(0, 80)))
  assert(
    where !== "the page body",
    `pressing "Show all …k characters" under a long command output removes the button and keyboard focus falls back to ${where}, so a keyboard user loses their place in the transcript`,
  )
})
