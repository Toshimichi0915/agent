import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("r3c-deleted-source", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  const dof = (
    await t.api(A, "POST", "/api/dofs", { kind: "push", name: "alpha", confidentiality: "PUBLIC", integrity: "TAINTED", acl: [{ kind: "user", id: me.id }] })
  ).body.id
  assert((await t.api(A, "PUT", `/api/workspaces/${wid}/resources/dof/${dof}`)).status === 200, "could not turn on the data source")
  const created = await t.api(A, "POST", `/api/workspaces/${wid}/schedules`, {
    name: "Watch",
    mode: "script",
    prompt: "",
    credentialIds: [],
    mcpServerIds: [],
    rrule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0",
    dtstart: "2026-01-01T09:00:00",
    tzid: "UTC",
    checkKind: "dof",
    checkDofId: dof,
  })
  assert(created.status < 300, `could not seed the schedule: ${JSON.stringify(created.body)}`)
  assert((await t.api(A, "DELETE", `/api/dofs/${dof}`)).status === 200, "could not delete the data source")
  await A.goto(`${t.BASE}/w/${wid}/schedules`)
  const card = A.locator("#main li", { has: A.getByRole("heading", { name: "Watch" }) })
  const summary = card.getByText(/^Looks for new or changed items in/)
  await summary.waitFor()
  const text = await summary.innerText()
  assert(
    !/you can't see/.test(text),
    `a schedule whose data source was deleted tells a System Admin, who can see every data source, that it watches one they can't see: ${JSON.stringify(text)}`,
  )
})
