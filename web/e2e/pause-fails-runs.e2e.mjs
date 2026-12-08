import { bash, say } from "./fake-model.mjs"
import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSchedule } from "./seed.mjs"

await run(
  "r24-pausefail",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
    let release
    t.model.push({ ...bash("ls", "Looking at the files first."), until: new Promise((done) => (release = done)) }, say("Nightly digest written."))
    t.db((db) =>
      seedSchedule(db, { id: "sc_night", workspaceId: wid, userId: me.id, name: "Nightly digest", next_fire_at: new Date(Date.now() - 1000).toISOString() }),
    )
    const running = async () => (await t.api(A, "GET", "/api/snapshot")).body.sessions.find((s) => s.scheduleId === "sc_night" && s.status === "running")
    for (let i = 0; i < 60 && !(await running()); i++) await A.waitForTimeout(500)
    const runId = (await running())?.id
    assert(runId, "the scheduled run did not start")

    await A.goto(`${t.BASE}/settings/admin/spending`)
    const pause = A.getByRole("switch", { name: "Pause hortus" })
    await pause.waitFor()
    const all = (await A.locator("#main").innerText()).replace(/\s+/g, " ")
    const description = all.slice(all.indexOf("What all workspaces"))
    let asked = ""
    await pause.click()
    const dialog = A.getByRole("alertdialog").or(A.getByRole("dialog"))
    if (
      await dialog.waitFor({ timeout: 1500 }).then(
        () => true,
        () => false,
      )
    ) {
      asked = (await dialog.innerText()).replace(/\s+/g, " ")
      await dialog.getByRole("button").filter({ hasText: /pause/i }).last().click()
    }
    await A.waitForFunction(() => document.querySelector("#g-paused")?.getAttribute("aria-checked") === "true")
    release()
    let status = "running"
    for (let i = 0; i < 60 && status === "running"; i++) {
      await A.waitForTimeout(500)
      status = (await t.api(A, "GET", `/api/sessions/${runId}`)).body.session.status
    }
    const warned = /scheduled run/i.test(asked) || /scheduled run/i.test(description)
    assert(
      status !== "failed" || warned,
      `Pausing hortus ended the scheduled run that was in progress as "${status}" (it can't be continued, only followed up), but nothing told the System Admin: the switch says only "running turns stop at their next step. Turn it off to resume." and there was ${asked ? `a dialog saying "${asked}"` : "no confirmation"}. Page text: ${description}`,
    )
  },
  { model: true, vm: true },
)
