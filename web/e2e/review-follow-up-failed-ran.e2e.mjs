import { bash, say } from "./fake-model.mjs"
import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSchedule } from "./seed.mjs"

await run(
  "r22-fufail",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
    t.model.push(bash("echo 'deploy: permission denied' >&2; exit 3"), say("Finished the nightly deploy."))
    t.db((db) =>
      seedSchedule(db, {
        id: "sc_dep",
        workspaceId: wid,
        userId: me.id,
        name: "Nightly deploy",
        mode: "execution",
        prompt: "Deploy the site.",
        next_fire_at: new Date(Date.now() - 1000).toISOString(),
      }),
    )
    await A.goto(`${t.BASE}/w/${wid}/schedules`)
    const runLink = A.getByRole("link", { name: /Open the run in progress|Last run/ }).first()
    await runLink.waitFor({ timeout: 90000 })
    await runLink.click()
    const follow = A.getByRole("button", { name: "Follow up" })
    await follow.waitFor({ timeout: 120000 })
    const row = A.locator("#conversation").getByRole("button", { name: /exit 3/ })
    const label = (await row.innerText()).replace(/\s+/g, " ").trim()
    assert(/Failed/.test(label), `control: the run page should mark the failed command, got "${label}"`)
    const runUrl = A.url()
    await follow.click()
    await A.waitForURL((u) => u.href !== runUrl)
    const record = A.locator("#conversation pre").first()
    await record.waitFor()
    const text = await record.innerText()
    const line = text.split("\n").find((l) => l.includes("exit 3")) ?? "(no line)"
    assert(
      /fail|error|exit code 3/i.test(line),
      `a scheduled run's only command failed (exit code 3, "permission denied"); the run's page reads "${label}". Pressing "Follow up" opens a session whose "Record of the scheduled run" lists it as "${line.trim()}" — the same wording as a command that worked, so the person (and the follow-up agent, which is given this record and finds it again under Past sessions) is told the deploy ran, while the agent's closing message "Finished the nightly deploy." does not say otherwise. Round 21 made the record say what became of each action (blocked, not run, stopped) but a failed one still reads as done. Full record:\n${text}`,
    )
  },
  { model: true, vm: true },
)
