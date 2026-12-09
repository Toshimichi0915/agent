import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run(
  "rsa-fast-label",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
    const now = new Date().toISOString()
    t.db((db) => {
      seedSession(db, {
        id: "s_sub",
        workspaceId: wid,
        userId: me.id,
        title: "Explore",
        events: [
          ["plan", "user_msg", { text: "Where is auth?", userId: me.id, attachmentIds: [] }],
          ["plan", "tool_call", { callId: "c1", name: "subagent", args: { tasks: [{ description: "Find auth code", prompt: "Where?", agent: "explore" }] } }],
          ["plan", "tool_result", { callId: "c1", name: "subagent", output: JSON.stringify({ results: [{ run_id: "sa_1" }] }) }],
          ["plan", "assistant_msg", { text: "Auth is in src/auth.ts." }],
        ],
      })
      db.prepare(
        `INSERT INTO subagent_runs (id, session_id, workspace_id, actor_user_id, created_parent_event_seq, last_parent_tool_call_id, execution_mode, mode,
           agent_name, description, prompt, cwd, model_tier, status, delivered_at, turns_used, summary, created, started, updated, finished)
         VALUES ('sa_1', 's_sub', ?, ?, 2, 'c1', 'foreground', 'plan', 'explore', 'Find auth code', 'Where?', '.', 'fast', 'completed', ?, 1,
           'Auth lives in src/auth.ts.', ?, ?, ?, ?)`,
      ).run(wid, me.id, now, now, now, now, now)
    })
    await A.goto(`${t.BASE}/w/${wid}/s/s_sub`)
    await A.getByRole("button", { name: /Find auth code/ }).click()
    const drawer = A.getByRole("dialog")
    await drawer.getByText("Model", { exact: true }).waitFor()
    const model = await drawer.locator("dt:has-text('Model') + dd").innerText()
    assert(
      model !== "Fast subagent model",
      "with no fast subagent model set up, the subagent ran on the agent's model, so the drawer should not say it used the fast one",
    )
  },
  { model: true },
)
