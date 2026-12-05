import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run("u2-nest", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  t.db((db) => {
    seedSession(db, {
      id: "s_0",
      workspaceId: wid,
      userId: me.id,
      title: "Session 0",
      status: "failed",
      error: "vm_boot_failed",
      closed: new Date().toISOString(),
    })
    seedSession(db, { id: "s_1", workspaceId: wid, userId: me.id, title: "Session 1" })
    seedSession(db, {
      id: "s_2",
      workspaceId: wid,
      title: "Session 2",
      status: "done",
      is_scheduled: 1,
      schedule_prompt: "Report.",
      closed: new Date().toISOString(),
    })
  })
  await A.goto(`${t.BASE}/w/${wid}`)
  const recent = A.locator("section", { hasText: "Recent sessions" })
  await recent.getByRole("link", { name: /Session 0/ }).waitFor()
  const nested = await recent.locator("a [tabindex='0']").count()
  const stops = []
  await recent.getByRole("link").first().focus()
  for (let i = 0; i < 6; i++) {
    stops.push(await A.evaluate(() => `${document.activeElement?.tagName}:${document.activeElement?.textContent?.trim().slice(0, 20)}`))
    await A.keyboard.press("Tab")
  }
  assert(
    nested === 0,
    `the "Recent sessions" links contain ${nested} focusable badges (Plan/Execution, Scheduled, Failed): extra tab stops nested inside links (invalid nested interactive content). Tab order: ${stops.join(" → ")}`,
  )
})
