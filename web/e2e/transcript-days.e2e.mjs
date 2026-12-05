import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run("ss-days", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  const midnight = new Date().setHours(0, 0, 0, 0)
  const said = (text) => ["plan", "user_msg", { text, userId: me.id, attachmentIds: [] }]
  const add = (db, id, seq, text, time) =>
    db
      .prepare("INSERT INTO session_events (session_id, seq, mode, kind, payload, created) VALUES (?, ?, 'plan', 'user_msg', ?, ?)")
      .run(id, seq, JSON.stringify(said(text)[2]), new Date(time).toISOString())
  t.db((db) => {
    seedSession(db, {
      id: "s_days",
      workspaceId: wid,
      userId: me.id,
      minutesAgo: 3 * 1440,
      events: [said("Three days ago"), ["plan", "assistant_msg", { text: "Same day answer" }]],
    })
    add(db, "s_days", 3, "Late yesterday", midnight - 60_000)
    add(db, "s_days", 4, "Early today", midnight + 60_000)
    add(db, "s_days", 5, "Just now", Date.now())
    seedSession(db, { id: "s_today", workspaceId: wid, userId: me.id, minutesAgo: 0, events: [said("First"), ["plan", "assistant_msg", { text: "Answer" }]] })
    seedSession(db, {
      id: "s_calls",
      workspaceId: wid,
      userId: me.id,
      mode: "execution",
      entry_mode: "direct_execution",
      minutesAgo: 0,
      events: [
        said("Deploy"),
        ["execution", "tool_call", { callId: "c1", name: "Bash", args: { command: "./skipped.sh" } }],
        ["execution", "tool_result", { callId: "c1", name: "Bash", output: "skipped: turn paused for approval/classifier", isError: true, synthetic: true }],
        ["execution", "tool_call", { callId: "c2", name: "Bash", args: { command: "./voided.sh" } }],
        ["execution", "tool_result", { callId: "c2", name: "Bash", output: "voided", isError: true, synthetic: true }],
        ["execution", "tool_call", { callId: "c3", name: "Bash", args: { command: "./stopped.sh" } }],
        ["execution", "tool_result", { callId: "c3", name: "Bash", output: "interrupted", isError: true, synthetic: true }],
        ["execution", "tool_call", { callId: "c4", name: "Bash", args: { command: "./fine.sh" } }],
        ["execution", "tool_result", { callId: "c4", name: "Bash", output: "ok", isError: false }],
        ["execution", "tool_call", { callId: "c5", name: "web_fetch", args: { url: "https://refused.example.net/" } }],
        [
          "execution",
          "tool_result",
          { callId: "c5", name: "web_fetch", output: "This address can only be opened if a person gave it.", isError: true, refused: true },
        ],
        ["execution", "tool_call", { callId: "c6", name: "web_fetch", args: { url: "https://broken.example.net/" } }],
        ["execution", "tool_result", { callId: "c6", name: "web_fetch", output: "HTTP 500", isError: true }],
        ["plan", "mode_transition", { from: "execution", to: "plan", phaseReset: true, reason: "The plan edits the wrong file." }],
        ["plan", "mode_transition", { from: "plan", to: "execution", phaseReset: true }],
        ["plan", "mode_transition", { from: "execution", to: "plan", phaseReset: true, userId: me.id }],
      ],
    })
    seedSession(db, {
      id: "s_queue",
      workspaceId: wid,
      userId: me.id,
      mode: "execution",
      entry_mode: "direct_execution",
      status: "running",
      minutesAgo: 0,
      events: [
        said("Build and publish"),
        ["execution", "tool_call", { callId: "q1", name: "Bash", args: { command: "./first.sh" } }],
        ["execution", "tool_result", { callId: "q1", name: "Bash", output: "ok", isError: false }],
        ["execution", "tool_call", { callId: "q2", name: "Bash", args: { command: "./second.sh" } }],
        ["execution", "tool_call", { callId: "q3", name: "Bash", args: { command: "./third.sh" } }],
        ["execution", "tool_call", { callId: "q4", name: "Read", args: { path: "fourth.md" } }],
        ["execution", "tool_call", { callId: "q5", name: "Write", args: { path: "/workspace/x.txt", content: "x" } }],
        ["execution", "tool_call", { callId: "q6", name: "mcp__tracker__lookup", args: {} }],
        ["execution", "tool_call", { callId: "q7", name: "future_tool", args: {} }],
      ],
    })
    seedSession(db, {
      id: "s_halt",
      workspaceId: wid,
      userId: me.id,
      mode: "execution",
      title: "Halted",
      status: "classifier_halted",
      events: [
        said("File the issue"),
        ["execution", "tool_call", { callId: "h1", name: "mcp__github__create_issue", args: { title: "Leak" } }],
        ["execution", "classifier_decision", { callId: "h1", allowed: false, gate: "C", reasoning: "Posts a token." }],
      ],
      approval: {
        kind: "classifier_override",
        payload: { callId: "h1", toolName: "mcp__github__create_issue", args: { title: "Leak" }, reason: "Posts a token." },
      },
    })
    seedSession(db, {
      id: "s_no",
      workspaceId: wid,
      userId: me.id,
      mode: "execution",
      entry_mode: "direct_execution",
      events: [
        said("Carry on"),
        ["execution", "tool_call", { callId: "r1", name: "request_plan_rollback", args: { reason: "I would like to replan." } }],
        ["execution", "tool_result", { callId: "r1", name: "request_plan_rollback", output: "Rejected by the user: Keep going.", isError: true }],
      ],
      approval: {
        kind: "rollback_to_plan",
        status: "rejected",
        reason: "Keep going.",
        decided_by_user_id: me.id,
        decided_at: new Date().toISOString(),
        payload: { callId: "r1", reason: "I would like to replan." },
      },
    })
    seedSession(db, {
      id: "s_now",
      workspaceId: wid,
      userId: me.id,
      mode: "execution",
      entry_mode: "direct_execution",
      status: "running",
      minutesAgo: 0,
      events: [said("Look it up"), ["execution", "tool_call", { callId: "n1", name: "mcp__tracker__lookup", args: {} }]],
    })
    seedSession(db, { id: "s_old", workspaceId: wid, userId: me.id, minutesAgo: 400 * 1440, events: [said("Long ago")] })
  })
  const dividers = () => A.locator("#conversation p").evaluateAll((els) => els.filter((el) => el.className.includes("before:h-px")).map((el) => el.textContent))
  const local = (daysAgo, options) =>
    A.evaluate(([daysAgo, options]) => new Date(Date.now() - daysAgo * 86_400_000).toLocaleDateString(undefined, options), [daysAgo, options])

  await A.goto(`${t.BASE}/w/${wid}/s/s_days`)
  await A.getByText("Just now").waitFor()
  const first = await local(3, { weekday: "short", month: "short", day: "numeric" })
  assert(
    JSON.stringify(await dividers()) === JSON.stringify([first, "Yesterday", "Today"]),
    `one divider per day change, in the viewer's time zone, got ${JSON.stringify(await dividers())}`,
  )
  const text = await A.locator("#conversation").innerText()
  const order = ["Three days ago", "Same day answer", "Yesterday", "Late yesterday", "Today", "Early today", "Just now"].map((part) => text.indexOf(part))
  assert(
    order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1])),
    `the dividers should sit at the day changes, got:\n${text}`,
  )
  const title = await A.locator("#conversation [title]").first().getAttribute("title")
  assert(
    title.includes(await local(3, { month: "short", day: "numeric" })) && title.includes(String(new Date(Date.now() - 3 * 86_400_000).getFullYear())),
    `the time label should carry the full date, got "${title}"`,
  )

  await A.goto(`${t.BASE}/w/${wid}/s/s_today`)
  await A.getByText("Answer").waitFor()
  assert((await dividers()).length === 0, `a transcript that is all today needs no divider, got ${JSON.stringify(await dividers())}`)
  t.db((db) => add(db, "s_today", 3, "Streamed later", Date.now()))
  await t.api(A, "PATCH", "/api/sessions/s_today", { title: "poke" })
  await A.getByText("Streamed later").waitFor()
  assert((await dividers()).length === 0, `a new event on the same day should add no divider, got ${JSON.stringify(await dividers())}`)
  const live = A.locator("#main p[role=status][aria-live=polite]")
  assert((await live.innerText()).trim() === "", `opening a session and a person's message should announce nothing, got "${await live.innerText()}"`)
  t.db((db) =>
    db
      .prepare("INSERT INTO session_events (session_id, seq, mode, kind, payload, created) VALUES ('s_today', 4, 'plan', 'assistant_msg', ?, ?)")
      .run(JSON.stringify({ text: "A new reply" }), new Date().toISOString()),
  )
  await t.api(A, "PATCH", "/api/sessions/s_today", { title: "poke again" })
  await live.getByText("hortus replied: A new reply").waitFor()

  await A.goto(`${t.BASE}/w/${wid}/s/s_calls`)
  const call = async (file, opened) => {
    const row = A.locator("#conversation").getByRole("button", { name: new RegExp(file) })
    await row.click()
    if (opened) await A.locator("#conversation").getByText(opened).waitFor()
    return (await row.innerText()).replace(/\s+/g, " ").trim()
  }
  assert((await call("skipped", "The agent stopped before running this.")) === "Tried to run ./skipped.sh Not run", `a skipped call: ${await call("skipped")}`)
  assert(
    (await call("voided", "This was cancelled because the session moved on.")) === "Tried to run ./voided.sh Not run",
    `a voided call: ${await call("voided")}`,
  )
  assert(
    (await call("stopped", "This was stopped before it finished. It may have been partly done.")) === "Ran ./stopped.sh Stopped",
    `an interrupted call: ${await call("stopped")}`,
  )
  assert((await call("fine")) === "Ran ./fine.sh", `a finished call: ${await call("fine")}`)
  assert(
    (await call("refused", "This address can only be opened if a person gave it.")) === "Tried to fetch https://refused.example.net/ Not allowed",
    `a refused call: ${await call("refused")}`,
  )
  assert((await call("broken", "HTTP 500")) === "Fetched https://broken.example.net/ Failed", `a failed call: ${await call("broken")}`)
  const switches = await A.locator("#conversation")
    .getByText(/(Returned|Switched) to/)
    .evaluateAll((els) => els.map((el) => el.innerText.replace(/\s+/g, " ").trim()))
  assert(
    JSON.stringify(switches) ===
      JSON.stringify([
        "Returned to Plan mode · the agent starts its work afresh, keeping the messages sent to it and the note below The plan edits the wrong file.",
        "Switched to Execution mode · the agent starts fresh from the approved plan",
        "Returned to Plan mode · by admin · the agent starts its work afresh, keeping the messages sent to it",
      ]),
    `mode switches: ${JSON.stringify(switches)}`,
  )

  await A.goto(`${t.BASE}/w/${wid}/s/s_queue`)
  const queue = A.locator("#conversation").getByRole("list", { name: "What the agent did" })
  await queue.getByRole("button", { name: /third/ }).waitFor()
  const rows = await queue
    .getByRole("button")
    .evaluateAll((els) => els.map((el) => `${el.innerText.replace(/\s+/g, " ").trim()}${el.querySelector("[aria-label='In progress']") ? " [spinner]" : ""}`))
  assert(
    JSON.stringify(rows) ===
      JSON.stringify([
        "Ran ./first.sh",
        "Running ./second.sh [spinner]",
        "Will run ./third.sh Waiting",
        "Will read fourth.md Waiting",
        "Will write /workspace/x.txt Waiting",
        "Will use tracker: lookup Waiting",
        "future_tool Waiting",
      ]),
    `only the first call without a result should be in progress, got ${JSON.stringify(rows)}`,
  )

  await A.goto(`${t.BASE}/w/${wid}/s/s_now`)
  const now = A.locator("#conversation").getByRole("button", { name: /lookup/ })
  await now.getByRole("img", { name: "In progress" }).waitFor()
  assert((await now.innerText()).replace(/\s+/g, " ").trim() === "Using tracker: lookup", `a connector call in progress: ${await now.innerText()}`)

  await A.goto(`${t.BASE}/w/${wid}/s/s_halt`)
  const blocked = A.locator("#conversation").getByRole("button", { name: /create_issue/ })
  await blocked.waitFor()
  assert(
    (await blocked.innerText()).replace(/\s+/g, " ").trim() === "Tried to use github: create_issue Blocked by safety check",
    `a blocked call: ${await blocked.innerText()}`,
  )
  await A.locator("section", { has: A.getByRole("heading", { name: "Paused by a safety check" }) })
    .getByText("Tried to use github: create_issue", { exact: true })
    .waitFor()
  await A.goto(`${t.BASE}/inbox`)
  await A.locator("section", { hasText: "Waiting for a decision" }).getByText("Tried to use github: create_issue", { exact: true }).waitFor()

  await A.goto(`${t.BASE}/w/${wid}/s/s_no`)
  await A.locator("#conversation q").getByText("Keep going.", { exact: true }).waitFor()

  await A.goto(`${t.BASE}/w/${wid}/s/s_old`)
  await A.getByText("Long ago").waitFor()
  const year = String(new Date(Date.now() - 400 * 86_400_000).getFullYear())
  assert(
    (await dividers()).length === 1 && (await dividers())[0].includes(year),
    `a day in another year should show the year, got ${JSON.stringify(await dividers())}`,
  )
})
