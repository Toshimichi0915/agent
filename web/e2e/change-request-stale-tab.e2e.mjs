import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run(
  "change-request-stale-tab",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const other = await t.page()
    await t.login(other, "admin", ADMIN_PW)
    const snapshot = async () => (await t.api(other, "GET", "/api/snapshot")).body
    const { me } = await snapshot()
    const wid = (await t.api(other, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
    const created = {
      name: "report",
      subdomain: "report",
      command: "npm start",
      port: 8000,
      cwd: ".",
      visibility: "private",
      credentialIds: [],
      enabled: false,
    }
    const { status, body } = await t.api(other, "POST", `/api/workspaces/${wid}/web-sites`, created)
    assert(status === 200, `adding the app failed: ${JSON.stringify(body)}`)
    t.db((db) => seedSession(db, { id: "s_late", title: "Speed up the app", workspaceId: wid, userId: me.id, status: "waiting" }))
    await A.goto(`${t.BASE}/w/${wid}`)
    const link = A.getByRole("link", { name: /Speed up the app/ }).first()
    await link.waitFor()

    let release
    const held = new Promise((resolve) => (release = resolve))
    await A.route("**/api/snapshot", async (route) => {
      await held
      await route.continue()
    })
    const before = { ...created, port: 9000 }
    const saved = await t.api(other, "PUT", `/api/web-sites/${body.id}`, before)
    assert(saved.status === 200, `changing the port failed: ${JSON.stringify(saved.body)}`)
    const site = { ...before, command: "npm run fast", fromMode: "plan", target: { id: body.id, revision: 2, before } }
    t.db((db) => {
      db.prepare("UPDATE sessions SET status = 'awaiting_approval' WHERE id = 's_late'").run()
      db.prepare(
        "INSERT INTO approvals (id, kind, session_id, requested_by_user_id, payload, status, created) VALUES ('a_late', 'web_site_update', 's_late', ?, ?, 'pending', ?)",
      ).run(me.id, JSON.stringify({ callId: "c1", reason: "It is slow.", site, review: { warnings: [], taintedOrigin: false } }), new Date().toISOString())
    })
    await link.click()
    const approve = A.getByRole("button", { name: "Approve change" })
    await approve.waitFor()
    release()
    await A.waitForResponse("**/api/snapshot")
    await A.waitForTimeout(500)
    await approve.click()
    await A.getByText("Approved. The change was made.", { exact: true }).waitFor()
    const now = (await snapshot()).webSites[0]
    assert(now.command === "npm run fast", `the start command should have changed: ${JSON.stringify(now)}`)
    assert(now.port === 9000, `the agent asked only for another start command, but approving also put the port back from 9000 to ${now.port}`)
  },
  { config: { web: { base_domain: "apps.test" } } },
)
