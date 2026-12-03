import { run, assert, ADMIN_PW, USER_PW } from "./lib.mjs"

await run("r24-wslimit", 8608, async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const alice = await t.addUser(A, "alice")
  const B = await t.page()
  await t.login(B, "alice", USER_PW)
  const wid = (await t.api(B, "POST", "/api/workspaces", { name: "alice-ws", ownerKind: "user", ownerId: alice })).body.id
  const day = new Date().toISOString().slice(0, 10)
  t.db((db) => db.prepare("INSERT INTO usage_daily (day, bucket, tokens, usd) VALUES (?, ?, 0, 20)").run(day, `workspace:${wid}`))

  await B.goto(`${t.BASE}/w/${wid}/new`)
  const notice = B.locator("#main div", { has: B.getByText("New sessions can't start right now", { exact: true }) }).last()
  await notice.waitFor()
  const said = (await notice.innerText()).replace(/\s+/g, " ")
  const w = (await t.api(B, "GET", "/api/snapshot")).body.workspaces.find((x) => x.id === wid)

  await B.goto(`${t.BASE}/settings/workspace/${wid}/budgets`)
  const daily = B.getByLabel("Daily budget")
  await daily.fill("30")
  await daily.press("Enter")
  const refusal = B.getByRole("alert").first()
  await refusal.waitFor()
  const refused = (await refusal.innerText()).trim()

  assert(
    /System Admin/.test(said),
    `alice owns this personal workspace, so she is its Workspace Admin, and the notice tells her: "${said}". Her daily budget is already at the ceiling (${w.dailyUsd} of ${w.maxDailyUsd}), which is the default for every new workspace, so when she goes to Budgets & limits and raises it she gets "${refused}". Only a System Admin can lift the ceiling, but the notice never says so.`,
  )
})
