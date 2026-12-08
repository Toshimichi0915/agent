import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("r4c-long-cmd", async (t) => {
  const A = await t.page("light", { width: 380, height: 760 })
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  const command = Array.from({ length: 120 }, (_, i) => `test -f reports/part-${i}.txt`).join(" && ")
  const created = await t.api(A, "POST", `/api/workspaces/${wid}/schedules`, {
    name: "Smoke",
    mode: "script",
    prompt: "",
    credentialIds: [],
    mcpServerIds: [],
    rrule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0",
    dtstart: "2026-01-01T09:00:00",
    tzid: "UTC",
    enabled: true,
    checkKind: "command",
    checkCommand: command,
  })
  assert(created.status < 300, `could not seed the schedule: ${JSON.stringify(created.body)}`)
  await A.goto(`${t.BASE}/w/${wid}/schedules?log=${created.body.id}`)
  const dialog = A.getByRole("dialog")
  await dialog.getByRole("heading", { name: "Check log: Smoke" }).waitFor()
  const empty = dialog.getByText("No checks yet")
  await empty.waitFor({ state: "attached" })
  const test = dialog.getByRole("button", { name: "Test check" })
  const seen = async (el) =>
    el.evaluate((node) => {
      const r = node.getBoundingClientRect()
      const box = node.closest("[role=dialog]").getBoundingClientRect()
      return r.height > 0 && r.top >= Math.max(0, box.top) && r.bottom <= Math.min(innerHeight, box.bottom)
    })
  await A.screenshot({ path: `${t.HOME}/long-command-log.png` })
  assert(
    (await seen(empty)) && (await seen(test)),
    "with a long command, the check log's description pushes the list and its buttons out of view; the summary should be shortened or scroll with the list",
  )
})
