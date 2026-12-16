import { ADMIN_PW, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run("u2-pal", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  t.db((db) => {
    const logs = db.prepare("SELECT id FROM data_sources WHERE owner_workspace_id = ?").get(wid).id
    const log = db.prepare(
      "INSERT INTO data_source_documents (data_source_id, doc_id, title, author, ts, integrity, body, metadata, updated) VALUES (?, ?, ?, '', ?, 'TAINTED', ?, '{}', ?)",
    )
    for (let i = 0; i < 110; i++) {
      seedSession(db, { id: `s_${i}`, workspaceId: wid, userId: me.id, title: `Report ${i}`, status: "done", minutesAgo: 10 + i })
      const now = new Date().toISOString()
      log.run(logs, `s_${i}`, `Report ${i}`, now, "User: write the report", now)
    }
  })
  await A.goto(`${t.BASE}/w/${wid}`)
  await A.getByText(/All of them are in the sidebar and in search/).waitFor()
  await A.keyboard.press("Control+k")
  await A.getByPlaceholder("Search sessions, data sources, workspaces, settings…").fill("Report 109")
  await A.getByRole("option", { name: /Report 109/ }).waitFor()
})
