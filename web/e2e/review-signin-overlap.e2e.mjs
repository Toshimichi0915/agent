import { run, assert, ADMIN_PW } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run("u2-overlap", 7906, async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  const signIn = async (name) => {
    const r = await t.api(A, "POST", "/api/credentials", {
      scope: "global",
      kind: "storage_state",
      name,
      description: "",
      confidentiality: "PRIVATE",
      acl: [{ kind: "user", id: me.id }],
      targetDomains: ["grafana.acme.dev"],
      storageState: { cookies: [{ name: "sid", value: name, domain: "grafana.acme.dev", path: "/" }], origins: [] },
    })
    assert(r.status === 200, `could not create ${name}: ${JSON.stringify(r)}`)
    assert((await t.api(A, "PUT", `/api/workspaces/${wid}/resources/credential/${r.body.id}`)).status === 200, "could not enable the credential")
    return r.body.id
  }
  const viewer = await signIn("grafana-viewer")
  const admin = await signIn("grafana-admin")
  const PLAN = "## Summary\nRead the dashboards.\n\n## Actions\n1. Open Grafana and read the error panel.\n"
  t.db((db) =>
    seedSession(db, {
      id: "s_plan",
      workspaceId: wid,
      userId: me.id,
      status: "awaiting_approval",
      events: [
        ["plan", "user_msg", { text: "Look at the Grafana errors", userId: me.id, attachmentIds: [] }],
        ["plan", "tool_call", { callId: "p1", name: "submit_plan", args: {} }],
      ],
      approval: { kind: "plan_to_execution", payload: { callId: "p1", planMd: PLAN, credentialIds: [viewer, admin], mcpServerIds: [] } },
    }),
  )
  await A.goto(`${t.BASE}/w/${wid}/s/s_plan`)
  const card = A.locator("[data-pending-approval]")
  await card.getByText("grafana-admin", { exact: true }).waitFor()
  const text = await card.innerText()
  assert(
    /grafana\.acme\.dev/.test(text) && /same site|overlap|both sign in|only one/i.test(text),
    `the plan card asks for two browser sign-ins for the same site (grafana.acme.dev) and says nothing about it; in the session only one of them takes effect (the later one wins for clashing cookies), so the approver cannot tell which account the agent will act as. The spec asks for overlapping target domains to be highlighted on approval cards. Card text:\n${text}`,
  )
})
