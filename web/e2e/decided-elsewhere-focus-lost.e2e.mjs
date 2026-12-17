import { say } from "./fake-model.mjs"
import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

const PLAN = "## Summary\nShip the fix.\n\n## Actions\n1. Edit `src/app.ts`.\n"

await run(
  "u7-elsewh",
  async (t) => {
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
          ["plan", "user_msg", { text: "Fix the bug", userId: me.id, attachmentIds: [] }],
          ["plan", "tool_call", { callId: "p1", name: "submit_plan", args: {} }],
        ],
        approval: { kind: "plan_to_execution", payload: { callId: "p1", planMd: PLAN, credentialIds: [], mcpServerIds: [] } },
      }),
    )
    t.model.push({ ...say("Understood, I will revise the plan."), delayMs: 3000 })
    await A.goto(`${t.BASE}/w/${wid}/s/s_plan`)
    await A.getByRole("button", { name: "Request changes" }).focus()

    const B = await t.page()
    await t.login(B, "admin", ADMIN_PW)
    const r = await t.api(B, "POST", "/api/approvals/a_s_plan/decide", { decision: "reject", reason: "Not like this." })
    assert(r.status === 200, `deciding from the second tab failed: ${JSON.stringify(r)}`)

    await A.getByText(/Plan\s*· Changes requested by admin/).waitFor()
    await A.waitForTimeout(1000)
    const focused = await A.evaluate(() =>
      document.activeElement === document.body || !document.activeElement
        ? "the page body"
        : `${document.activeElement.tagName} "${document.activeElement.textContent?.trim().slice(0, 40)}"`,
    )
    assert(
      !focused.startsWith("the page body"),
      `the keyboard focus was on the plan card's "Request changes" button when the plan was decided in another tab (or by another approver); the button disappeared and focus fell to ${focused}, so a keyboard or screen-reader user is thrown back to the top of the page`,
    )
  },
  { model: true, vm: true },
)
