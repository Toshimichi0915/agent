import { ADMIN_PW, assert, run, USER_PW } from "./lib.mjs"

await run(
  "r22-glim",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const alice = await t.addUser(A, "alice")
    const G = (await t.api(A, "POST", "/api/groups", { name: "team" })).body.id
    await t.api(A, "PUT", `/api/groups/${G}/members/${me.id}`, { isAdmin: true })
    await t.api(A, "PUT", `/api/groups/${G}/members/${alice}`, { isAdmin: false })
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "team-ws", ownerKind: "group", ownerId: G })).body.id
    t.db((db) => db.prepare("INSERT INTO usage_daily (day, bucket, tokens, usd) VALUES (?, 'global', 0, 50)").run(new Date().toISOString().slice(0, 10)))

    const B = await t.page()
    await t.login(B, "alice", USER_PW)
    const seen = {}
    for (const [who, page] of [
      ["alice (member)", B],
      ["admin (System Admin)", A],
    ]) {
      await page.goto(`${t.BASE}/w/${wid}/new`)
      const composer = page.getByLabel("Message to hortus")
      await composer.waitFor()
      const notice = page.locator("#main").getByText(/spending limit/)
      const before = (await notice.count()) ? (await notice.first().innerText()).replace(/\s+/g, " ").trim() : "(nothing)"
      let said = "(the message box is disabled)"
      if (await composer.isEnabled()) {
        await composer.fill("Summarize the open issues")
        await composer.press("Enter")
        const toast = page
          .locator("[data-sonner-toast], [role=status], [role=alert]")
          .filter({ hasText: /spending limit/ })
          .first()
        await toast.waitFor({ timeout: 10000 })
        said = (await toast.innerText())
          .replace(/\s+/g, " ")
          .trim()
          .replace(/^Notification /, "")
      }
      seen[who] = { before, said }
    }
    const explained = Object.values(seen).every(({ before, said }) => /resets|tomorrow|00:00/.test(before + said) && /admin/i.test(before + said))
    assert(
      explained,
      `the server-wide daily spending limit has been reached (the workspace's own limit has not). On "What should hortus work on?" nothing warns about it before typing, and sending only shows a toast: ${Object.entries(
        seen,
      )
        .map(([who, { before, said }]) => `${who}: notice before sending ${JSON.stringify(before)}, toast ${JSON.stringify(said)}`)
        .join(
          "; ",
        )}. Neither says when it resets or who can raise it — unlike the workspace limit, whose notice round 21 made say "It resets at 00:00 UTC …, or a Workspace Admin can raise it." The same bare sentence is the transcript notice when a running session hits it.`,
    )
  },
  { vm: true, config: { limits: { global_daily_usd: 10 } } },
)
