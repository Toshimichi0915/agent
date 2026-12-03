import { run, assert, ADMIN_PW } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run("u7-addall", 7756, async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  t.db((db) =>
    seedSession(db, {
      id: "s_exec",
      workspaceId: wid,
      userId: me.id,
      title: "Execution session",
      mode: "execution",
      entry_mode: "direct_execution",
      events: [
        ["execution", "user_msg", { text: "Deploy the site", userId: me.id, attachmentIds: [] }],
        ["execution", "assistant_msg", { text: "I need credentials for that." }],
      ],
    }),
  )
  await A.goto(`${t.BASE}/w/${wid}/s/s_exec`)
  await A.getByRole("button", { name: "Add credential or connector" }).click()
  const dialog = A.getByRole("dialog")
  await dialog.getByRole("heading", { name: "Add a credential or connector" }).waitFor()
  const text = await dialog.innerText()
  assert(
    !/already available to this session/.test(text),
    `the workspace has no credentials or connectors at all and the session has none, yet "Add a credential or connector" says: "${text.match(/[^\n]*already available[^\n]*/)?.[0]}" — a user reads this as "the session already has everything" instead of "nothing is turned on for this workspace; a Workspace Admin can turn some on"`,
  )
})
