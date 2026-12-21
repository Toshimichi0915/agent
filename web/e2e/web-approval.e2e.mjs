import { ADMIN_PW, assert, run, USER_PW } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run(
  "web-approval",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const admin = (await t.api(A, "GET", "/api/snapshot")).body.me
    const bob = await t.addUser(A, "bob")
    const gid = (await t.api(A, "POST", "/api/groups", { name: "team" })).body.id
    await t.api(A, "PUT", `/api/groups/${gid}/members/${admin.id}`, { isAdmin: true })
    await t.api(A, "PUT", `/api/groups/${gid}/members/${bob}`, { isAdmin: false })
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "team", ownerKind: "group", ownerId: gid })).body.id

    const args = { name: "report", command: "python3 -m http.server $PORT", port: 8000, visibility: "public", reason: "So the team can read the report." }
    const site = { name: "report", subdomain: "", command: args.command, port: 8000, cwd: ".", visibility: "public", credentialIds: [], fromMode: "plan" }
    t.db((db) =>
      seedSession(db, {
        id: "s_web",
        workspaceId: wid,
        userId: bob,
        title: "Host the report",
        status: "awaiting_approval",
        events: [
          ["plan", "user_msg", { text: "Host the report", userId: bob, attachmentIds: [] }],
          ["plan", "tool_call", { callId: "w1", name: "request_web_site", args }],
        ],
        approval: { kind: "web_site_register", payload: { callId: "w1", reason: args.reason, site, review: { warnings: [], taintedOrigin: false } } },
      }),
    )
    const B = await t.page()
    await t.login(B, "bob", USER_PW)
    await B.goto(`${t.BASE}/w/${wid}/s/s_web`)
    const cardOf = (page) => page.locator("#main section", { has: page.getByRole("heading", { name: "Request to host a web app" }) })
    const bobCard = cardOf(B)
    await bobCard.getByText("So the team can read the report.").waitFor()
    assert((await bobCard.getByLabel("Name").inputValue()) === "report", "the card should show the requested name")
    assert(await bobCard.getByLabel("Name").isDisabled(), "a member who can't approve should not be able to edit the request")
    assert(await bobCard.getByRole("button", { name: "Approve and start app" }).isDisabled(), "a member should not be able to approve a web app")
    assert(await bobCard.getByRole("button", { name: "Reject" }).isEnabled(), "a member should still be able to reject")
    await bobCard.getByText(/can approve a web app\. You can still reject it\./).waitFor()
    await bobCard.getByText("Public apps are on the open internet").waitFor()

    await A.goto(`${t.BASE}/w/${wid}/s/s_web`)
    const card = cardOf(A)
    await card.getByLabel("Name").waitFor()
    assert(await card.getByLabel("Name").isEnabled(), "a Workspace Admin should be able to edit the request")
    assert((await card.getByLabel("Address").getAttribute("placeholder")) === "automatic", "an empty address should say it is chosen automatically")
    await card.getByLabel("Port").fill("80")
    await card.getByText("Use a port from 1024 to 65535.").waitFor()
    assert(await card.getByRole("button", { name: "Approve and start app" }).isDisabled(), "an invalid port should block approval")
    await card.getByLabel("Port").fill("8001")
    await card.getByRole("button", { name: "Approve and start app" }).click()
    await A.getByRole("alertdialog").getByRole("button", { name: "Make public" }).click()
    await A.getByText("Approved. The app is starting.", { exact: true }).waitFor()
    await A.locator("#main section", { has: A.getByRole("heading", { name: "Request to host a web app" }) })
      .getByText(/Approved with changes by admin/)
      .waitFor()

    const saved = (await t.api(A, "GET", "/api/snapshot")).body.webSites.find((s) => s.name === "report")
    assert(
      saved && saved.port === 8001 && saved.visibility === "public" && saved.enabled && /^report-[a-z0-9]{6}$/.test(saved.subdomain),
      `the approved app was not saved as edited: ${JSON.stringify(saved)}`,
    )

    await B.goto(`${t.BASE}/w/${wid}/apps`)
    const row = B.locator("#main li", { has: B.getByRole("button", { name: "Actions for report" }) })
    await row.getByText("Port 8001 · /workspace · python3 -m http.server $PORT").waitFor()
    assert((await B.getByRole("button", { name: "New web app" }).count()) === 0, "a member should not be offered to add apps")
    await B.getByRole("button", { name: "Actions for report" }).click()
    await B.getByRole("menuitem", { name: "Restart app" }).waitFor()
    assert(
      (await B.getByRole("menuitem", { name: "Edit" }).count()) === 0 && (await B.getByRole("menuitem", { name: "Delete" }).count()) === 0,
      "a member should not be offered to edit or delete apps",
    )
    await B.keyboard.press("Escape")
    await B.getByText("Only Workspace Admins can add, change, or turn off apps.", { exact: false }).waitFor()
  },
  { model: false, vm: false, config: { web: { base_domain: "apps.test" } } },
)
