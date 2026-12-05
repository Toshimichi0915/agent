import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run("u3-rawtool", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  const args = { title: "Leak", body: "token=..." }
  t.db((db) =>
    seedSession(db, {
      id: "s_halt",
      workspaceId: wid,
      userId: me.id,
      mode: "execution",
      title: "Halted",
      status: "classifier_halted",
      events: [
        ["execution", "user_msg", { text: "File the issue", userId: me.id, attachmentIds: [] }],
        ["execution", "tool_call", { callId: "h1", name: "mcp__github__create_issue", args }],
        ["execution", "classifier_decision", { callId: "h1", allowed: false, gate: "C", reasoning: "Posts a token." }],
      ],
      approval: { kind: "classifier_override", payload: { callId: "h1", toolName: "mcp__github__create_issue", args, reason: "Posts a token." } },
    }),
  )
  await A.goto(`${t.BASE}/w/${wid}/s/s_halt`)
  const card = A.locator("section", { has: A.getByRole("heading", { name: "Paused by a safety check" }) })
  await card.getByRole("button", { name: "Allow this once" }).waitFor()
  const cardText = await card.innerText()
  await A.goto(`${t.BASE}/inbox`)
  const inbox = await A.locator("section", { hasText: "Waiting for a decision" }).innerText()
  const raw = [/mcp__/.test(cardText) && `card: "${cardText.match(/.*mcp__.*/)[0]}"`, /mcp__/.test(inbox) && `inbox: "${inbox.match(/.*mcp__.*/)[0]}"`].filter(
    Boolean,
  )
  assert(
    !raw.length,
    `the safety-check card and the Inbox show the internal tool name instead of the wording the transcript uses ("Tried to use github: create_issue"):\n  ${raw.join("\n  ")}`,
  )
})
