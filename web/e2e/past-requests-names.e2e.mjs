import { ADMIN_PW, assert, run, USER_PW } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

const hourAgo = () => new Date(Date.now() - 3_600_000).toISOString()

await run("past-names", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const bob = await t.addUser(A, "bob")
  const mallory = await t.addUser(A, "mallory")
  const groupId = (await t.api(A, "POST", "/api/groups", { name: "team" })).body.id
  await t.api(A, "PUT", `/api/groups/${groupId}/members/${bob}`, { isAdmin: true })
  await t.api(A, "PUT", `/api/groups/${groupId}/members/${mallory}`, { isAdmin: false })
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "team-ws", ownerKind: "group", ownerId: groupId })).body.id
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const mine = (await t.api(A, "POST", "/api/workspaces", { name: "admin-ws", ownerKind: "user", ownerId: me.id })).body.id
  const closed = (kind, payload, by, record) => ({ kind, payload, status: "approved", decided_at: hourAgo(), decided_by_user_id: by, record })
  t.db((db) => {
    seedSession(db, {
      id: "s_left",
      workspaceId: wid,
      userId: mallory,
      approval: closed("rollback_to_plan", { callId: "r1", reason: "The API changed." }, mallory, { items: [], edits: {} }),
    })
    seedSession(db, {
      id: "s_allowed",
      workspaceId: wid,
      userId: mallory,
      events: [
        ["execution", "tool_call", { callId: "c1", name: "Bash", args: { command: "git push" } }],
        ["execution", "classifier_decision", { callId: "c1", override: "allow_once", userId: mallory }],
        ["execution", "tool_result", { callId: "c1", name: "Bash", output: "pushed" }],
      ],
      approval: {
        ...closed("classifier_override", { callId: "c1", toolName: "Bash", args: { command: "git push" }, reason: "Pushes." }, mallory, {
          items: [],
          edits: {},
        }),
        decided_at: new Date(Date.now() - 7_200_000).toISOString(),
      },
    })
    seedSession(db, {
      id: "s_deleted",
      workspaceId: mine,
      userId: me.id,
      approval: closed("add_credential", { callId: "a1", credentialId: "crd_deleted", reason: "To deploy." }, me.id, null),
    })
    const schedule = {
      name: "watch-dash",
      mode: "plan",
      prompt: "Find out why it is down.",
      credentialIds: [],
      mcpServerIds: [],
      rrule: "FREQ=DAILY",
      dtstart: "2026-01-01T09:00:00",
      tzid: "UTC",
      maxRuntimeMin: 30,
      checkKind: "web_site",
      checkCommand: "",
      checkCwd: ".",
      checkTimeoutS: 30,
      checkCredentialIds: [],
      checkConfig: { path: "/" },
      checkWebSiteId: "site_deleted",
      checkDataSourceId: null,
      triggerAfterFailures: 1,
      cooldownMin: 15,
      retriggerPolicy: "cooldown",
      maxTriggersPerDay: 20,
      fromMode: "plan",
      upcoming: [],
    }
    seedSession(db, {
      id: "s_watch",
      workspaceId: mine,
      userId: me.id,
      approval: closed("schedule_register", { callId: "w1", schedule, credentialIds: [], mcpServerIds: [] }, me.id, null),
    })
  })
  const removed = await t.api(A, "DELETE", `/api/groups/${groupId}/members/${mallory}`)
  assert(removed.status === 200, `could not remove a member: ${JSON.stringify(removed)}`)

  const problems = []
  await A.goto(`${t.BASE}/inbox/requests?request=a_s_deleted`)
  const asked = A.getByRole("dialog").getByRole("listitem")
  await asked.first().waitFor()
  if (/don't have access/.test(await asked.first().innerText()))
    problems.push(`a System Admin who can see every credential is told "${await asked.first().innerText()}" about a deleted one`)

  await A.goto(`${t.BASE}/inbox/requests?request=a_s_watch`)
  const check = A.getByRole("dialog").getByText(/^Web app health:/)
  await check.waitFor()
  if (/you can't see/.test(await check.innerText()))
    problems.push(`a person who can see every app of the workspace is told "${await check.innerText()}" about a deleted app`)

  const B = await t.page()
  await t.login(B, "bob", USER_PW)
  await B.goto(`${t.BASE}/inbox/requests`)
  const row = B.locator("#main button[aria-haspopup=dialog]").first()
  await row.waitFor()
  if (!/Approved by mallory/.test(await row.innerText()))
    problems.push(`a request should still say who decided it after that person left the group, got "${(await row.innerText()).split("\n")[0]}"`)
  await B.goto(`${t.BASE}/inbox/requests?by=%20&workspace=w_deleted`)
  await B.getByText("2 requests", { exact: true }).waitFor()
  await B.goto(`${t.BASE}/w/${wid}/s/s_allowed`)
  const tool = B.getByRole("button", { name: /Ran git push/ })
  await tool.waitFor()
  if (!/Allowed once by mallory/.test(await tool.innerText()))
    problems.push(`the action and its request should name the same person, but the action says "${(await tool.innerText()).replace(/\s+/g, " ")}"`)
  assert(!problems.length, problems.join("; "))
})
