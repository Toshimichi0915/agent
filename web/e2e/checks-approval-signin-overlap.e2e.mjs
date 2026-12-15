import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run("r5c-signin-overlap", async (t) => {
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
  const editor = await signIn("editor", "grafana.acme.dev")
  const schedule = {
    name: "Dashboards up",
    prompt: "",
    mode: "script",
    rrule: "FREQ=HOURLY;BYMINUTE=0",
    dtstart: "2026-12-04T00:00:00",
    tzid: "UTC",
    maxRuntimeMin: 30,
    credentialIds: [],
    mcpServerIds: [],
    checkKind: "command",
    checkCommand: "node smoke.js",
    checkCwd: ".",
    checkTimeoutS: 30,
    checkCredentialIds: [viewer, editor],
    checkConfig: null,
    checkWebSiteId: null,
    checkDataSourceId: null,
    triggerAfterFailures: 1,
    cooldownMin: 15,
    retriggerPolicy: "cooldown",
    maxTriggersPerDay: 20,
    fromMode: "plan",
    upcoming: [],
  }
  t.db((db) =>
    seedSession(db, {
      id: "s_sched",
      workspaceId: wid,
      userId: me.id,
      title: "Watch the dashboards",
      status: "awaiting_approval",
      events: [
        ["plan", "user_msg", { text: "Watch the dashboards", userId: me.id, attachmentIds: [] }],
        ["plan", "tool_call", { callId: "r1", name: "request_schedule", args: { name: "Dashboards up" } }],
      ],
      approval: {
        kind: "schedule_register",
        payload: { callId: "r1", credentialIds: [], mcpServerIds: [], schedule, review: { warnings: [], taintedOrigin: false } },
      },
    }),
  )
  await A.goto(`${t.BASE}/w/${wid}/s/s_sched`)
  const card = A.locator("section", { has: A.getByRole("heading", { name: "Schedule request" }) })
  await card.getByRole("button", { name: "Approve schedule" }).waitFor()
  const text = await card.innerText()
  assert(text.includes("viewer") && text.includes("editor"), `the card should list the command's credentials:\n${text}`)
  assert(
    /both sign in to/i.test(text),
    `the command's credentials “viewer” and “editor” both sign in to grafana.acme.dev; the spec asks the schedule request card to highlight overlapping sign-ins of check_credentials, as the plan card and the schedule form do. Card text:\n${text}`,
  )
})
