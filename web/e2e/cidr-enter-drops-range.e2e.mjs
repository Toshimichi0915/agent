import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("cidr-enter-drops-range", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const r = await t.api(A, "POST", "/api/workspaces", { name: "ws1", ownerKind: "user", ownerId: (await t.api(A, "GET", "/api/snapshot")).body.me.id })
  assert(r.status === 200, "create ws")
  await A.goto(`${t.BASE}/settings/admin/workspaces`)
  await A.getByRole("button", { name: "Actions for ws1" }).click()
  await A.getByRole("menuitem", { name: "Quota, ceiling & network" }).click()
  const d = A.getByRole("dialog")
  await d.getByLabel("IP range").fill("10.20.30.0/24")
  await d.getByLabel("IP range").press("Enter")
  await A.waitForTimeout(800)
  const stillOpen = await d.isVisible()
  const snap = await t.api(A, "GET", "/api/snapshot")
  const cidrs = snap.body.workspaces.find((w) => w.name === "ws1").egressAllowCidrs
  assert(
    stillOpen && cidrs.length === 0,
    `pressing Enter in "IP range" ${stillOpen ? "kept the dialog open" : "submitted and closed the whole Limits dialog"}; saved egress ranges = ${JSON.stringify(cidrs)} (the typed 10.20.30.0/24 was silently dropped)`,
  )
  const listed = await d.getByText("10.20.30.0/24", { exact: true }).count()
  assert(listed === 1, "Enter in IP range did not add the range to the list")
})
