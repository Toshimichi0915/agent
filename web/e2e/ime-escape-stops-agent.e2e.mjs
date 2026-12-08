import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run("u2-imeesc", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  t.db((db) =>
    seedSession(db, {
      id: "s_run",
      workspaceId: wid,
      userId: me.id,
      title: "Working",
      status: "running",
      events: [["plan", "user_msg", { text: "Research this", userId: me.id, attachmentIds: [] }]],
    }),
  )
  await A.goto(`${t.BASE}/w/${wid}/s/s_run`)
  const composer = A.getByLabel("Message to hortus")
  await A.getByRole("button", { name: /Stop the agent/ }).waitFor()
  await composer.fill("次の質問")
  await composer.evaluate((el) =>
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 229, isComposing: true, bubbles: true, cancelable: true })),
  )
  await A.waitForTimeout(1500)
  const status = (await t.api(A, "GET", "/api/sessions/s_run")).body.session.status
  assert(
    status === "running",
    `pressing Escape to cancel an IME conversion (Japanese/Chinese/Korean input) while typing the next message stops the agent: status is now "${status}"`,
  )
})
