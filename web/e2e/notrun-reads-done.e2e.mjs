import { ADMIN_PW, assert, run } from "./lib.mjs"

await run(
  "r20-nrdone",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
    t.model.push({
      text: "Building first, then I'll look for the leftover TODOs.",
      tools: [
        { name: "Bash", input: { command: "sleep 120" } },
        { name: "Grep", input: { pattern: "TODO" } },
        { name: "LS", input: {} },
      ],
    })
    const started = await t.api(A, "POST", `/api/workspaces/${wid}/sessions`, {
      text: "Build, then list the TODOs",
      attachmentIds: [],
      entryMode: "direct_execution",
      credentialIds: [],
      mcpServerIds: [],
    })
    assert(started.status === 200, `could not start a session: ${JSON.stringify(started)}`)
    await A.goto(`${t.BASE}/w/${wid}/s/${started.body.id}`)
    const conversation = A.locator("#conversation")
    await conversation.getByRole("img", { name: "In progress" }).first().waitFor({ timeout: 120000 })
    const grep = conversation.getByRole("button", { name: /TODO/ })
    const ls = conversation.getByRole("button", { name: /\/workspace/ })
    await grep.getByText("Waiting", { exact: true }).waitFor()
    const queued = (await grep.innerText()).replace(/\s+/g, " ").trim()
    await A.getByRole("button", { name: /Stop the agent/ }).click()
    await A.locator("#main").getByText("Waiting for you", { exact: true }).first().waitFor()
    await grep.getByText("Not run", { exact: true }).waitFor()
    const grepLabel = (await grep.innerText()).replace(/\s+/g, " ").trim()
    const lsLabel = (await ls.innerText()).replace(/\s+/g, " ").trim()
    const bashLabel = (await conversation.getByRole("button", { name: /sleep 120/ }).innerText()).replace(/\s+/g, " ").trim()
    assert(/^Will search for\b/.test(queued), `control: while queued the search should read "Will search for TODO · Waiting", got "${queued}"`)
    assert(
      !/^Searched for\b/.test(grepLabel) && !/^Listed\b/.test(lsLabel),
      `the agent answered with three calls ("sleep 120", a search for TODO, a listing of /workspace). The person pressed Stop while the first was running, so the other two never started. The rows now read "${grepLabel}" and "${lsLabel}" (next to "${bashLabel}"): the past tense says the search and the listing happened, the badge says they did not. Commands, writes and web calls already switch to "Tried to … · Not run", but the round-19 wording table (src/shared/wording.ts) has no "tried" form for Read, LS, Glob, Grep, the data-source tools, browser_snapshot/screenshot and the request_* tools, so they fall back to the "done" form. Expected e.g. "Tried to search for TODO · Not run" / "Tried to list /workspace · Not run".`,
    )
  },
  { model: true, vm: true },
)
