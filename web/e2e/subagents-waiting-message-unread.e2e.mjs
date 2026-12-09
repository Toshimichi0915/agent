import { say } from "./fake-model.mjs"
import { ADMIN_PW, assert, run } from "./lib.mjs"
import { gate, spawn, withSubagentModel } from "./subagent-model.mjs"

await run(
  "rsa-waiting-msg",
  async (t) => {
    const child = await withSubagentModel(t)
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
    const composer = A.getByLabel("Message to hortus")
    const thinking = gate()
    const report = gate()
    child.push({ ...say("Auth lives in src/auth.ts."), until: report.promise })
    t.model.push(
      { ...spawn([{ description: "Find auth code", prompt: "Where is auth handled?", agent: "explore" }]), until: thinking.promise },
      say("Reading your message now."),
      say("Thanks for the results."),
    )
    await A.goto(`${t.BASE}/w/${wid}/new`)
    await composer.fill("Map the code")
    await composer.press("Enter")
    await A.waitForURL(/\/s\//)
    await A.getByRole("button", { name: "Stop the agent (Esc)" }).waitFor({ timeout: 60000 })
    await composer.fill("Also look at the tests")
    await composer.press("Enter")
    const waitingList = A.getByRole("region", { name: "Messages waiting for the agent" })
    await waitingList.getByText("Also look at the tests", { exact: true }).waitFor()
    thinking.open()
    await A.locator(".md").getByText("Reading your message now.").waitFor({ timeout: 60000 })
    const unread = await waitingList.getByText("Also look at the tests", { exact: true }).count()
    const run = t.db((db) => db.prepare("SELECT status, error, execution_mode FROM subagent_runs").get())
    report.open()
    assert(
      run.status === "running" && run.execution_mode === "background",
      `a message waiting when the agent starts a subagent should move it to the background, but it ended as ${run.status} (${run.error})`,
    )
    assert(unread === 0, "a message sent just before the agent started waiting for subagents should not sit unread until they finish")
  },
  { model: true, vm: true },
)
