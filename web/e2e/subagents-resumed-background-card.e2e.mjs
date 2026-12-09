import { say } from "./fake-model.mjs"
import { ADMIN_PW, assert, run } from "./lib.mjs"
import { gate, spawn, withSubagentModel } from "./subagent-model.mjs"

await run(
  "rsa-resume-bg-card",
  async (t) => {
    const child = await withSubagentModel(t)
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
    const composer = A.getByLabel("Message to hortus")
    const step = gate()
    child.push({ tools: [{ name: "Read", input: { path: "README.md" } }], until: step.promise }, say("Partial: auth is somewhere in src/."))
    t.model.push(
      spawn([{ description: "Find auth code", prompt: "Where is auth handled?", agent: "explore", max_turns: 1 }], true),
      say("It is looking."),
      say("It ran out of steps."),
    )
    await A.goto(`${t.BASE}/w/${wid}/new`)
    await composer.fill("Where is auth?")
    await composer.press("Enter")
    await A.waitForURL(/\/s\//)
    await A.locator(".md").getByText("It is looking.").waitFor({ timeout: 60000 })
    step.open()
    await A.locator(".md").getByText("It ran out of steps.").waitFor({ timeout: 30000 })
    const ended = t.db((db) => db.prepare("SELECT id, status FROM subagent_runs").get())
    assert(ended.status === "max_turns_reached", `setup: the subagent should have reached its step limit, found ${ended.status}`)

    const followUp = gate()
    child.push({ ...say("Auth is in src/auth.ts."), until: followUp.promise })
    t.model.push({ tools: [{ name: "subagent", input: { tasks: [{ resume_id: ended.id, prompt: "Keep looking." }] } }] }, say("Found it."))
    await composer.fill("Keep going")
    await composer.press("Enter")
    await A.getByText("Waiting for 1 subagent").waitFor({ timeout: 30000 })
    const first = A.locator("#conversation section").first()
    const firstText = (await first.innerText()).replace(/\s+/g, " ")
    followUp.open()
    assert(!/\bDone\b/.test(firstText), `the earlier card should not say the first task was done when it reached its step limit, found: ${firstText}`)
  },
  { model: true, vm: true },
)
