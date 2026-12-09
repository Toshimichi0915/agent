import { say } from "./fake-model.mjs"
import { ADMIN_PW, assert, run } from "./lib.mjs"
import { gate, withSubagentModel } from "./subagent-model.mjs"

await run(
  "rsa-resume-card",
  async (t) => {
    const child = await withSubagentModel(t)
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
    const composer = A.getByLabel("Message to hortus")
    const subagent = (task) => ({ tools: [{ name: "subagent", input: { tasks: [task] } }] })
    child.push(say("Auth lives in src/auth.ts."))
    t.model.push(subagent({ description: "Find auth code", prompt: "Where is auth handled?", agent: "explore" }), say("Auth is in src/auth.ts."))
    await A.goto(`${t.BASE}/w/${wid}/new`)
    await composer.fill("Where is auth?")
    await composer.press("Enter")
    await A.waitForURL(/\/s\//)
    await A.locator(".md").getByText("Auth is in src/auth.ts.").waitFor({ timeout: 60000 })
    const first = A.locator("#conversation section").first()
    await first.getByText("Ran 1 subagent").waitFor()
    await first.getByText("Auth lives in src/auth.ts.").waitFor()

    const runId = t.db((db) => db.prepare("SELECT id FROM subagent_runs").get().id)
    const followUp = gate()
    child.push({ ...say("Login is handled in src/login.ts."), until: followUp.promise })
    t.model.push(subagent({ resume_id: runId, prompt: "And where is login handled?" }), say("Login is in src/login.ts."))
    await composer.fill("And login?")
    await composer.press("Enter")
    await A.getByText("Waiting for 1 subagent").waitFor()
    const titleWhileResumed = await first.locator("h2").innerText()
    followUp.open()
    await A.locator(".md").getByText("Login is in src/login.ts.").waitFor({ timeout: 20000 })
    const firstText = await first.innerText()
    assert(/^Ran 1 subagent/.test(titleWhileResumed), `the earlier card should keep saying what happened then, found "${titleWhileResumed}"`)
    assert(firstText.includes("Auth lives in src/auth.ts."), `the earlier card should keep the first report, found:\n${firstText}`)
  },
  { model: true, vm: true },
)
