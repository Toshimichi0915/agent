import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run(
  "rv3-cred",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
    const cid = (
      await t.api(A, "POST", "/api/credentials", {
        scope: "global",
        kind: "env",
        name: "deploy-token",
        description: "",
        confidentiality: "PRIVATE",
        acl: [{ kind: "user", id: me.id }],
        targetDomains: [],
        env: [{ key: "DEPLOY", value: "x", secret: true }],
      })
    ).body.id
    await t.api(A, "PUT", `/api/workspaces/${wid}/resources/credential/${cid}`)
    const args = { name: "report", command: "python3 -m http.server $PORT", port: 8000, visibility: "private", reason: "So the team can read the report." }
    const site = { name: "report", subdomain: "", command: args.command, port: 8000, cwd: ".", visibility: "private", credentialIds: [], fromMode: "plan" }
    t.db((db) =>
      seedSession(db, {
        id: "s_web",
        workspaceId: wid,
        userId: me.id,
        title: "Host the report",
        status: "awaiting_approval",
        events: [
          ["plan", "user_msg", { text: "Host the report", userId: me.id, attachmentIds: [] }],
          ["plan", "tool_call", { callId: "w1", name: "request_web_site", args }],
        ],
        approval: { kind: "web_site_register", payload: { callId: "w1", reason: args.reason, site, review: { warnings: [], taintedOrigin: false } } },
      }),
    )
    await A.goto(`${t.BASE}/w/${wid}/s/s_web`)
    const card = A.locator("#main section", { has: A.getByRole("heading", { name: "Request to host a web app" }) })
    await card.getByLabel("Name").waitFor()
    const box = card.getByRole("checkbox", { name: /deploy-token/ })
    if ((await box.count()) === 0) return
    assert(await box.isEnabled(), "unreachable")
    await box.click()
    await card.getByRole("button", { name: "Approve and start app" }).click()
    const outcome = await Promise.race([
      A.getByText("Approved. The app is starting.", { exact: true })
        .waitFor()
        .then(() => "approved"),
      A.getByText("Only credentials the agent asked for can be attached here.")
        .first()
        .waitFor()
        .then(() => "refused"),
    ])
    assert(
      outcome === "approved",
      `the approval card lets a Workspace Admin tick "deploy-token", which the agent did not ask for, but approving then fails with "Only credentials the agent asked for can be attached here."`,
    )
  },
  { model: false, vm: false, config: { web: { base_domain: "apps.test" } } },
)
