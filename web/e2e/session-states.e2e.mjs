import { ADMIN_PW, assert, run, USER_PW } from "./lib.mjs"
import { seedBlob, seedNotification, seedSchedule, seedSession } from "./seed.mjs"

const PLAN =
  "## Summary\nShip the fix.\n\n## Actions\n1. Edit `src/app.ts`.\n2. Run the tests.\n\n## Declassified Facts\nNone.\n\n## Requested Credentials & MCP Servers\nNone.\n"

await run("ss-states", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const admin = (await t.api(A, "GET", "/api/snapshot")).body.me
  const bob = await t.addUser(A, "bob")
  const gid = (await t.api(A, "POST", "/api/groups", { name: "platform" })).body.id
  for (const [id, isAdmin] of [
    [admin.id, true],
    [bob, false],
  ]) {
    assert((await t.api(A, "PUT", `/api/groups/${gid}/members/${id}`, { isAdmin })).status === 200, "could not add a group member")
  }
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "states", ownerKind: "group", ownerId: gid })).body.id
  assert(wid, "workspace was not created")

  const long = []
  for (let i = 1; i <= 320; i++) {
    long.push(["plan", "user_msg", { text: `Question number ${i}`, userId: admin.id, attachmentIds: [] }])
    long.push(["plan", "assistant_msg", { text: `Answer number ${i} with a very long unbroken token ${"x".repeat(120)}` }])
    long.push(["plan", "tool_call", { callId: `c${i}`, name: "Read", args: { path: `/workspace/a-rather-long-directory-name/file-${i}.ts` } }])
    long.push(["plan", "tool_result", { callId: `c${i}`, name: "Read", output: `contents ${i}`, isError: false }])
  }
  long.push(["plan", "context_compaction", { summary: "Earlier answers were summarized.", trigger: "auto" }])
  long.push(["plan", "tool_call", { callId: "shot", name: "browser_screenshot", args: {} }])
  long.push([
    "plan",
    "tool_result",
    { callId: "shot", name: "browser_screenshot", output: "Screenshot taken.", isError: false, image: { blobId: "blob1", mimeType: "image/png" } },
  ])
  long.push(["plan", "tool_call", { callId: "gone", name: "Grep", args: { pattern: "TODO" } }])
  long.push(["plan", "tool_result", { callId: "gone", name: "Grep", output: "interrupted", isError: true, synthetic: true }])
  long.push(["plan", "tool_call", { callId: "bad", name: "web_fetch", args: { url: "https://example.com/missing" } }])
  long.push(["plan", "tool_result", { callId: "bad", name: "web_fetch", output: "HTTP 404", isError: true }])
  long.push(["plan", "system_notice", { text: "The time limit was reached, so the agent was stopped." }])
  long.push(["plan", "assistant_msg", { text: "Final answer of the long session." }])

  t.db((db) => {
    seedSession(db, {
      id: "s_long",
      workspaceId: wid,
      userId: admin.id,
      title: "A long research session with a title that goes on for a while",
      events: long,
      workspace_read: 1,
      usage_usd: 4.2,
      turns: 41,
      accesses: [
        { source_kind: "web", source_ref: "https://example.com/page", confidentiality: "PUBLIC", integrity: "TAINTED", pi_flagged: 1 },
        { source_kind: "upload", source_ref: "u_missing", confidentiality: "PUBLIC", integrity: "TAINTED" },
      ],
    })
    seedSession(db, {
      id: "s_plan",
      workspaceId: wid,
      userId: admin.id,
      title: "Plan waiting for a decision",
      status: "awaiting_approval",
      events: [
        ["plan", "user_msg", { text: "Fix the bug", userId: admin.id, attachmentIds: [] }],
        ["plan", "assistant_msg", { text: "" }],
        ["plan", "tool_call", { callId: "p1", name: "submit_plan", args: { markdown: PLAN, credentials: [], mcp_servers: [] } }],
      ],
      approval: {
        kind: "plan_to_execution",
        payload: {
          callId: "p1",
          planMd: PLAN,
          credentialIds: [],
          mcpServerIds: [],
          review: { warnings: [{ issue: "The plan edits files the request did not mention.", quote: "Edit `src/app.ts`." }], taintedOrigin: false },
        },
      },
    })
    seedSession(db, {
      id: "s_failed",
      workspaceId: wid,
      userId: bob,
      title: "Failed session",
      status: "failed",
      error: "vm_boot_failed",
      closed: new Date().toISOString(),
      events: [["plan", "user_msg", { text: "Hello", userId: bob, attachmentIds: [] }]],
    })
    seedSession(db, {
      id: "s_aborted",
      workspaceId: wid,
      userId: bob,
      title: "Stopped session",
      status: "aborted",
      mode: "execution",
      error: "credential_revoked",
      closed: new Date().toISOString(),
    })
    seedSession(db, {
      id: "s_queued",
      workspaceId: wid,
      userId: bob,
      title: "Queued session",
      status: "queued",
      events: [["plan", "user_msg", { text: "Waiting to start", userId: bob, attachmentIds: [] }]],
    })
    seedSchedule(db, { id: "sc_daily", workspaceId: wid, userId: admin.id, name: "Daily digest" })
    seedNotification(db, {
      workspace_id: wid,
      user_id: bob,
      session_id: "s_plan",
      event_type: "plan_approval_needed",
      title: "A plan needs approval",
      console_url: `/w/${wid}/s/s_plan`,
    })
  })
  seedBlob(t.HOME, "s_long", "blob1")

  const main = A.locator("#main")
  await A.goto(`${t.BASE}/w/${wid}/s/s_long`)
  await main.locator(".md").getByText("Final answer of the long session.").waitFor()
  await main.getByText("Untrusted content read").waitFor()
  await main.getByText("$4.20 of $5.00 · 41 of 50 turns").waitFor()
  await main.getByText("The time limit was reached, so the agent was stopped.").waitFor()
  await main.getByText("Earlier conversation was summarized to make room").waitFor()
  const shot = main.getByRole("img", { name: /Screenshot the agent took/ })
  await shot.waitFor()
  assert(await shot.evaluate((img) => img.complete && img.naturalWidth === 10), "the screenshot did not load")
  await main
    .getByRole("button", { name: /Looked for files|Searched for TODO/ })
    .getByText("Stopped")
    .waitFor()
  await main
    .getByRole("button", { name: /Fetched https:\/\/example.com\/missing/ })
    .getByText("Failed")
    .waitFor()
  const rendered = () => main.locator(".md").count()
  const before = await rendered()
  assert(before < 320, `a long transcript should not render every entry at once (rendered ${before} replies)`)
  assert((await main.getByText("Question number 1", { exact: true }).count()) === 0, "the oldest entry should be hidden at first")
  await main.getByRole("button", { name: /Show earlier messages/ }).click()
  assert((await rendered()) > before, "earlier entries did not appear")
  const scroller = main.locator("div.overflow-y-auto").first()
  assert(await scroller.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), "the transcript scrolls sideways")
  await A.getByRole("button", { name: "Details" }).click()
  const details = A.getByRole("dialog")
  await details.getByText("https://example.com/page").waitFor()
  await details.getByText("Workspace files read").waitFor()
  await details.getByRole("button", { name: "Close" }).click()
  await details.waitFor({ state: "hidden" })

  const B = await t.page("dark", { width: 380, height: 760 })
  await t.login(B, "bob", USER_PW)
  await B.goto(`${t.BASE}/inbox`)
  const waiting = B.locator("section", { hasText: "Waiting for a decision" })
  await waiting.getByText("Someone else decides").waitFor()
  await B.getByRole("link", { name: /A plan needs approval/ }).click()
  await B.waitForURL(/\/s\/s_plan$/)
  const card = B.locator("section", { has: B.getByRole("heading", { name: "Review plan" }) })
  await card
    .getByText("You can view this request but not decide it. It is waiting for admin, who is driving this session, or a Workspace Admin (admin).")
    .waitFor()
  await card.getByText("The plan edits files the request did not mention.").waitFor()
  for (const name of ["Approve and start", "Request changes"])
    assert(await card.getByRole("button", { name }).isDisabled(), `${name} should be disabled for a viewer who may not decide`)
  assert((await card.getByRole("tab", { name: "Edit" }).count()) === 0, "a viewer who may not approve should not get the plan editor")
  assert(await B.getByLabel("Message to hortus").isDisabled(), "the composer should be disabled while a request waits")
  const fits = () => B.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)
  assert(await fits(), "the session page overflows at 380px")
  await B.waitForFunction(async () => (await (await fetch("/api/snapshot")).json()).notifications.every((n) => n.read))

  await B.goto(`${t.BASE}/w/${wid}/s/s_failed`)
  await B.getByText("This session failed because its sandbox could not start.").waitFor()
  await B.goto(`${t.BASE}/w/${wid}/s/s_aborted`)
  await B.getByText("This session was stopped because a credential it used was removed or is no longer allowed.").waitFor()
  await B.goto(`${t.BASE}/w/${wid}/s/s_queued`)
  await B.getByText("Starting…").waitFor()
  await B.getByRole("button", { name: /Stop the agent/ }).waitFor()
  await B.goto(`${t.BASE}/w/${wid}/s/s_long`)
  await B.locator(".md").getByText("Final answer of the long session.").waitFor()
  assert(await fits(), "a long transcript overflows at 380px")
  await B.goto(`${t.BASE}/w/${wid}/schedules`)
  const digest = B.locator("li", { has: B.getByRole("heading", { name: "Daily digest" }) })
  await digest.getByText(/Every day at 9 AM/).waitFor()
  await B.getByText("Only a Workspace Admin (admin) can create or change schedules.").waitFor()
  assert(await digest.getByRole("switch").isDisabled(), "a member should not be able to toggle a schedule")
  assert(
    (await B.getByRole("button", { name: "New schedule" }).count()) === 0 && (await B.getByRole("button", { name: /Actions for/ }).count()) === 0,
    "a member should not get schedule actions",
  )
  assert(await fits(), "the schedules page overflows at 380px")
  await B.goto(`${t.BASE}/w/${wid}/s/s_nope`)
  await B.getByText("Session not found").waitFor()
  await B.goto(`${t.BASE}/w/${wid}/new`)
  await B.getByRole("heading", { name: "What should hortus work on?" }).waitFor()
  assert(await fits(), "the new session page overflows at 380px")
  await B.goto(`${t.BASE}/w/${wid}`)
  const recent = B.locator("section", { hasText: "Recent sessions" })
  await recent
    .getByRole("link", { name: /Failed session/ })
    .getByText("Failed", { exact: true })
    .waitFor()
  assert(await fits(), "the overview overflows at 380px")
})
