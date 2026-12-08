import { ADMIN_PW, assert, run } from "./lib.mjs"

await run(
  "r18-qtried",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
    t.model.push({
      text: "Building first, then running the tests.",
      tools: [
        { name: "Bash", input: { command: "sleep 120" } },
        { name: "Bash", input: { command: "npm test" } },
      ],
    })
    const started = await t.api(A, "POST", `/api/workspaces/${wid}/sessions`, {
      text: "Build and test",
      attachmentIds: [],
      entryMode: "direct_execution",
      credentialIds: [],
      mcpServerIds: [],
    })
    assert(started.status === 200, `could not start a session: ${JSON.stringify(started)}`)
    await A.goto(`${t.BASE}/w/${wid}/s/${started.body.id}`)
    const conversation = A.locator("#conversation")
    await conversation.getByRole("img", { name: "In progress" }).first().waitFor({ timeout: 120000 })
    const queued = conversation.getByRole("button", { name: /npm test/ })
    await queued.getByText("Waiting", { exact: true }).waitFor()
    const label = (await queued.innerText()).replace(/\s+/g, " ").trim()
    assert(
      !/^Tried to\b/.test(label),
      `while the agent's first command ("sleep 120") runs, the second command, which has not started yet, reads "${label}". "Tried to run" is the wording used for a command that was attempted and then not run or blocked; next to "Waiting" it reads as if hortus already attempted "npm test" and it is now stuck. A queued call should read like something still to come, for example "Run npm test · Waiting" or "Will run npm test · Waiting".`,
    )
  },
  { model: true, vm: true },
)
