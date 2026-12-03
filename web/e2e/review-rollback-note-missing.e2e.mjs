import { run, assert, ADMIN_PW } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run("r21-rbnote", 8456, async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  t.db((db) =>
    seedSession(db, {
      id: "s_x",
      workspaceId: wid,
      userId: me.id,
      title: "Fix the build",
      mode: "execution",
      entry_mode: "direct_execution",
      events: [
        ["execution", "user_msg", { text: "Fix the failing build in CI", userId: me.id, attachmentIds: [] }],
        ["execution", "assistant_msg", { text: "I changed the build script. Anything else?" }],
      ],
    }),
  )
  await A.goto(`${t.BASE}/w/${wid}/s/s_x`)
  await A.getByText("Anything else?").waitFor()
  await A.getByRole("button", { name: "Back to Plan mode" }).click()
  await A.getByRole("alertdialog").getByRole("button", { name: "Back to Plan mode" }).click()
  const divider = A.locator("#conversation").getByText(/Returned to Plan mode/)
  await divider.waitFor()
  const text = (await divider.innerText()).replace(/\s+/g, " ").trim()
  const quoted = await A.locator("#conversation q").count()
  const problems = []
  if (/note below/.test(text) && quoted === 0) problems.push(`it says "the agent keeps only the note below", but there is no note below it (the person pressed the button; nobody wrote a note). The agent in fact keeps the person's earlier messages ("Fix the failing build in CI")`)
  if (!/by admin/.test(text)) problems.push(`it does not say who did it (other switches read "… · by admin")`)
  assert(
    !problems.length,
    `after the person presses "Back to Plan mode" and confirms, the transcript shows the divider "${text}": ${problems.join("; and ")}.`,
  )
})
