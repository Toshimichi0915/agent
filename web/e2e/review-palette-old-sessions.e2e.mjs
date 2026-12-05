import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run("u2-pal", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  t.db((db) => {
    for (let i = 0; i < 110; i++) seedSession(db, { id: `s_${i}`, workspaceId: wid, userId: me.id, title: `Report ${i}`, status: "done", minutesAgo: 10 + i })
  })
  await A.goto(`${t.BASE}/w/${wid}`)
  await A.getByText(/All of them are in the sidebar and in search/).waitFor()
  await A.keyboard.press("Control+k")
  await A.getByPlaceholder("Search sessions, workspaces, settings…").fill("Report 109")
  await A.waitForTimeout(500)
  const found = await A.getByRole("option", { name: /Report 109/ }).count()
  assert(
    found === 1,
    `the overview says every session is "in search", but searching for the 110th newest session ("Report 109") finds nothing: the palette only indexes the newest 100 sessions`,
  )
})
