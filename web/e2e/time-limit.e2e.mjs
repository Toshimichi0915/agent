import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run("time-limit", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  t.db((db) =>
    seedSession(db, {
      id: "s_w",
      workspaceId: wid,
      userId: me.id,
      title: "Waiting",
      events: [
        ["plan", "user_msg", { text: "hi", userId: me.id, attachmentIds: [] }],
        ["plan", "assistant_msg", { text: "Hello there" }],
      ],
    }),
  )

  await A.goto(`${t.BASE}/settings/workspace/${wid}/budgets`)
  const plan = A.getByLabel("Plan mode time limit")
  await plan.fill("7")
  await plan.press("Enter")
  for (let i = 0; i < 50 && (await t.api(A, "GET", "/api/snapshot")).body.workspaces.find((w) => w.id === wid).defaultPlanTimeLimitMin !== 7; i++)
    await A.waitForTimeout(100)

  await A.goto(`${t.BASE}/w/${wid}/s/s_w`)
  await A.getByText("Hello there").waitFor()
  await A.getByRole("button", { name: "Details" }).click()
  const sheet = A.getByRole("dialog", { name: "Session details" })
  await sheet.getByText("7 min each time").waitFor()
  await A.keyboard.press("Escape")
  await sheet.waitFor({ state: "hidden" })

  await A.getByRole("button", { name: "Session actions" }).click()
  await A.getByRole("menuitem", { name: "Change time limit" }).click()
  const dialog = A.getByRole("dialog", { name: "Change time limit" })
  await dialog.getByLabel("Minutes each time the agent works").fill("90")
  await dialog.getByRole("button", { name: "Save" }).click()
  await dialog.waitFor({ state: "hidden" })
  await A.getByRole("button", { name: "Details" }).click()
  await sheet.getByText("1 h 30 min each time (set for this session)").waitFor()
  assert((await t.api(A, "GET", "/api/sessions/s_w")).body.session.ownTimeLimitMin === 90, "the session's own time limit should be stored")
})
