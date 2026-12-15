import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("r2c-ds-gone", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  const source = async (name) => {
    const id = (
      await t.api(A, "POST", "/api/data-sources", { kind: "push", name, confidentiality: "PUBLIC", integrity: "TAINTED", acl: [{ kind: "user", id: me.id }] })
    ).body.id
    const on = await t.api(A, "PUT", `/api/workspaces/${wid}/resources/data_source/${id}`)
    assert(on.status === 200, `could not turn on ${name}: ${JSON.stringify(on.body)}`)
    return id
  }
  const alpha = await source("alpha")
  await source("beta")
  const created = await t.api(A, "POST", `/api/workspaces/${wid}/schedules`, {
    name: "Watch",
    mode: "script",
    prompt: "",
    credentialIds: [],
    mcpServerIds: [],
    rrule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0",
    dtstart: "2026-01-01T09:00:00",
    tzid: "UTC",
    checkKind: "data_source",
    checkDataSourceId: alpha,
  })
  assert(created.status < 300, `could not seed the schedule: ${JSON.stringify(created.body)}`)
  await t.api(A, "DELETE", `/api/workspaces/${wid}/resources/data_source/${alpha}`)
  await A.goto(`${t.BASE}/w/${wid}/schedules`)
  await A.getByRole("button", { name: "Actions for Watch" }).click()
  await A.getByRole("menuitem", { name: "Edit" }).click()
  const dialog = A.getByRole("dialog")
  const shown = await dialog.getByLabel("Data source", { exact: true }).evaluate((el) => el.selectedOptions[0]?.textContent ?? "")
  await dialog.getByRole("button", { name: "Save changes" }).click()
  await dialog.waitFor({ state: "hidden" })
  const saved = (await t.api(A, "GET", "/api/snapshot")).body.schedules[0]
  assert(
    shown !== "beta" || saved.checkDataSourceId !== alpha,
    "editing a schedule whose data source was turned off for the workspace shows another data source (beta) as chosen, but saving keeps the old one (alpha)",
  )
})
