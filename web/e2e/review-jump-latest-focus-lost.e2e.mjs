import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

const PLAN = `## Summary\nClean up the build.\n\n## Actions\n${Array.from({ length: 12 }, (_, i) => `${i + 1}. Step ${i + 1}.`).join("\n")}\n`

await run("u3-jump", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  t.db((db) =>
    seedSession(db, {
      id: "s_plan",
      workspaceId: wid,
      userId: me.id,
      title: "Plan",
      status: "awaiting_approval",
      events: [
        ["plan", "user_msg", { text: "Clean up", userId: me.id, attachmentIds: [] }],
        ["plan", "tool_call", { callId: "p1", name: "submit_plan", args: {} }],
      ],
      approval: {
        kind: "plan_to_execution",
        payload: {
          callId: "p1",
          planMd: PLAN,
          credentialIds: [],
          mcpServerIds: [],
          review: { warnings: [{ issue: "The plan deletes files the request did not mention.", quote: "Step 3." }], taintedOrigin: false },
        },
      },
    }),
  )
  await A.goto(`${t.BASE}/w/${wid}/s/s_plan`)
  const jump = A.getByRole("button", { name: "Jump to the latest message" })
  await jump.waitFor()
  await jump.focus()
  await A.keyboard.press("Enter")
  await A.waitForTimeout(500)
  const where = await A.evaluate(() => (document.activeElement === document.body ? "the page body" : document.activeElement?.outerHTML.slice(0, 100)))
  assert(
    where !== "the page body",
    `while a plan waits for approval the page opens scrolled to the card's top and shows "Jump to the latest message"; pressing it moves focus to the composer, which is disabled, so the button disappears and keyboard focus is lost (focus is on ${where})`,
  )
})
