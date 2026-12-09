import { say } from "./fake-model.mjs"
import { ADMIN_PW, assert, run } from "./lib.mjs"
import { spawn, withSubagentModel } from "./subagent-model.mjs"

await run(
  "rsa-refused",
  async (t) => {
    await withSubagentModel(t)
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
    const tasks = ["one", "two", "three", "four", "five"].map((n) => ({ description: `Look at ${n}`, prompt: `Look at ${n}`, agent: "explore" }))
    t.model.push(
      spawn(tasks),
      spawn(
        tasks.slice(0, 2).map((task) => ({ ...task, cwd: "no-such-folder" })),
        true,
      ),
      say("I'll do it myself."),
    )
    await A.goto(`${t.BASE}/w/${wid}/new`)
    await A.getByLabel("Message to hortus").fill("Look at five things")
    await A.getByLabel("Message to hortus").press("Enter")
    await A.locator(".md").getByText("I'll do it myself.").waitFor({ timeout: 60000 })
    const started = t.db((db) => db.prepare("SELECT count(*) AS n FROM subagent_runs").get().n)
    assert(started === 0, `no subagent should have started, found ${started}`)
    const titles = await A.locator("#conversation section h2").allInnerTexts()
    assert(titles.length === 2, `expected two subagent cards, found ${JSON.stringify(titles)}`)
    for (const title of titles) assert(!/^(Ran|Started) \d/.test(title), `a refused request should not say subagents ran or started: "${title}"`)
  },
  { model: true, vm: true },
)
