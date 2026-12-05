import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run("ss-overlap", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  const signIn = async (name, domain) => {
    const r = await t.api(A, "POST", "/api/credentials", {
      scope: "global",
      kind: "storage_state",
      name,
      description: "",
      confidentiality: "PRIVATE",
      acl: [{ kind: "user", id: me.id }],
      targetDomains: [domain],
      storageState: { cookies: [{ name: "sid", value: name, domain, path: "/" }], origins: [] },
    })
    assert(r.status === 200, `could not create ${name}: ${JSON.stringify(r)}`)
    await t.api(A, "PUT", `/api/workspaces/${wid}/resources/credential/${r.body.id}`)
    return r.body.id
  }
  const viewer = await signIn("viewer", "grafana.acme.dev")
  const admin = await signIn("admin-login", "grafana.acme.dev")
  const parent = await signIn("parent", "acme.dev")
  const other = await signIn("other", "notacme.dev")
  t.db((db) => {
    seedSession(db, {
      id: "s_plan",
      workspaceId: wid,
      userId: me.id,
      status: "awaiting_approval",
      events: [
        ["plan", "user_msg", { text: "Look", userId: me.id, attachmentIds: [] }],
        ["plan", "tool_call", { callId: "p1", name: "submit_plan", args: {} }],
      ],
      approval: { kind: "plan_to_execution", payload: { callId: "p1", planMd: "## Plan\n1. Look.", credentialIds: [viewer, parent, other], mcpServerIds: [] } },
    })
    seedSession(db, {
      id: "s_exec",
      workspaceId: wid,
      userId: me.id,
      mode: "execution",
      entry_mode: "direct_execution",
      events: [["execution", "user_msg", { text: "Deploy", userId: me.id, attachmentIds: [] }]],
    })
  })
  const warnings = async (scope) =>
    (await scope.getByText(/both sign in to/).allInnerTexts())
      .map((text) => text.replace(/^(\S+) and (\S+) /, (_, a, b) => `${[a, b].sort().join(" and ")} `))
      .join(" / ")
  const tick = (scope, name) =>
    scope
      .locator("label", { hasText: new RegExp(`^${name}`) })
      .getByRole("checkbox")
      .click()
  const surface = async (scope, where) => {
    await tick(scope, "viewer")
    await tick(scope, "other")
    assert((await warnings(scope)) === "", `${where}: unrelated sites should not be flagged, got: ${await warnings(scope)}`)
    await tick(scope, "parent")
    assert(
      (await warnings(scope)) === "parent and viewer both sign in to grafana.acme.dev",
      `${where}: a site and its parent should be flagged, got: ${await warnings(scope)}`,
    )
    await tick(scope, "parent")
    await tick(scope, "admin-login")
    assert(
      (await warnings(scope)) === "admin-login and viewer both sign in to grafana.acme.dev",
      `${where}: the same site should be flagged, got: ${await warnings(scope)}`,
    )
    await tick(scope, "viewer")
    assert((await warnings(scope)) === "", `${where}: sign-ins that are not ticked should not be flagged, got: ${await warnings(scope)}`)
  }

  await A.goto(`${t.BASE}/w/${wid}/new`)
  await A.getByRole("button", { name: /How to start/ }).click()
  await A.getByRole("menuitemradio", { name: /Start working/ }).click()
  await A.getByRole("button", { name: /Credentials and connectors/ }).click()
  await surface(A.getByRole("dialog"), "new session")

  await A.goto(`${t.BASE}/w/${wid}/s/s_exec`)
  await A.getByRole("button", { name: "Add credential or connector" }).click()
  await A.getByRole("dialog").getByRole("heading", { name: "Add a credential or connector" }).waitFor()
  await surface(A.getByRole("dialog"), "add access")
  assert(await A.getByRole("dialog").getByRole("button", { name: "Add to session" }).isEnabled(), "an overlap should warn, not block")

  await A.goto(`${t.BASE}/w/${wid}/s/s_plan`)
  const card = A.locator("[data-pending-approval]")
  await card.getByText("parent", { exact: true }).waitFor()
  assert((await warnings(card)) === "parent and viewer both sign in to grafana.acme.dev", `plan card: got: ${await warnings(card)}`)
  assert(await card.getByRole("button", { name: "Approve and start" }).isEnabled(), "an overlap on the plan card should warn, not block")
  await tick(card, "parent")
  assert((await warnings(card)) === "", `plan card: unticking one should clear the warning, got: ${await warnings(card)}`)
})
