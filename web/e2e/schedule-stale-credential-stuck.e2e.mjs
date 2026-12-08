import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("u3-stuck", async (t) => {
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
  const created = await t.api(A, "POST", `/api/workspaces/${wid}/schedules`, {
    name: "Deploy",
    prompt: "Deploy main.",
    mode: "execution",
    credentialIds: [cid],
    mcpServerIds: [],
    rrule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0",
    dtstart: "2026-01-01T09:00:00",
    tzid: "UTC",
    maxRuntimeMin: 30,
    enabled: true,
  })
  assert(created.status === 200, `could not create the schedule: ${JSON.stringify(created)}`)
  await t.api(A, "DELETE", `/api/workspaces/${wid}/resources/credential/${cid}`)

  await A.goto(`${t.BASE}/w/${wid}/schedules`)
  await A.getByRole("button", { name: "Actions for Deploy" }).click()
  await A.getByRole("menuitem", { name: "Edit" }).click()
  const dialog = A.getByRole("dialog")
  await dialog.getByRole("heading", { name: "Edit schedule" }).waitFor()
  const listed = await dialog.getByText("deploy-token").count()
  await dialog.getByRole("button", { name: "Save changes" }).click()
  const outcome = await Promise.race([
    dialog.waitFor({ state: "hidden" }).then(() => "saved"),
    dialog
      .getByRole("alert")
      .waitFor()
      .then(async () => dialog.getByRole("alert").innerText()),
  ])
  assert(
    outcome === "saved" || listed > 0,
    `after "deploy-token" is turned off for the workspace (which marks the workspace as needing attention because the schedule still uses it), the schedule's Edit form does not list the credential, yet keeps it and sends it, so saving fails with "${outcome.replace(/\s+/g, " ")}" and the admin has no way to remove it from the schedule`,
  )
})
