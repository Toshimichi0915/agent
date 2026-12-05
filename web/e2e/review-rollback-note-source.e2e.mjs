import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

const PLAN =
  "## Summary\nRetry with a smaller change.\n\n## Actions\n1. Edit `src/app.ts`.\n\n## Declassified Facts\nNone.\n\n## Requested Credentials & MCP Servers\nNone.\n"

await run("r15-rbnote", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  t.db((db) =>
    seedSession(db, {
      id: "s_rb",
      workspaceId: wid,
      userId: me.id,
      status: "awaiting_approval",
      title: "Fix the build",
      events: [
        ["plan", "user_msg", { text: "Fix the build", userId: me.id }],
        ["plan", "mode_transition", { from: "execution", to: "plan", phaseReset: true, reason: "The approved plan edits the wrong file." }],
        ["plan", "tool_call", { callId: "p1", name: "submit_plan", args: { markdown: PLAN, credentials: [], mcp_servers: [] } }],
      ],
      accesses: [{ source_kind: "rollback", source_ref: "agent", confidentiality: "PUBLIC", integrity: "TAINTED" }],
      approval: {
        kind: "plan_to_execution",
        payload: { callId: "p1", planMd: PLAN, credentialIds: [], mcpServerIds: [], review: { warnings: [], taintedOrigin: false } },
      },
    }),
  )
  await A.goto(`${t.BASE}/w/${wid}/s/s_rb`)
  const card = A.locator("section[data-pending-approval]")
  await card.getByRole("heading", { name: "Review plan" }).waitFor()
  const read = (await card.locator("ul", { has: A.getByText("Untrusted", { exact: true }) }).innerText()).replace(/\s+/g, " ").trim()
  const pill = A.locator("#main").getByText("Untrusted content read")
  await pill.hover()
  const tip =
    (await A.getByRole("tooltip")
      .innerText()
      .catch(() => "")) ||
    ((await pill.getAttribute("title")) ?? "")
  assert(
    !/^agent agent note/i.test(read),
    `after the agent itself asked to go back to Plan mode (no web page, upload or chat message was read), the plan card's "What the agent read while planning" lists "${read}" (an internal reference "agent" followed by "agent note"), and the header shows "Untrusted content read" whose explanation says: "${tip.trim()}"`,
  )
})
