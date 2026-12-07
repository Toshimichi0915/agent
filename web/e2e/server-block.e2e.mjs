import { say } from "./fake-model.mjs"
import { ADMIN_PW, assert, run, USER_PW } from "./lib.mjs"
import { seedSchedule, seedSession } from "./seed.mjs"

const PLAN = "## Summary\nRefresh the report.\n\n## Actions\n1. Rewrite `reports/weekly.md`.\n"
const PAUSED = "hortus is paused by a System Admin."
const SERVER = /^Today's spending limit for this server has been reached\. It resets at 00:00 UTC( \(.+ your time\))?, or a System Admin can raise it\./
const WORKSPACE =
  /^Today's spending limit for this workspace has been reached\. It resets at 00:00 UTC( \(.+ your time\))?, or a Workspace Admin can raise it\./
const CEILING =
  /^Today's spending limit for this workspace has been reached\. It resets at 00:00 UTC( \(.+ your time\))?, or a System Admin can raise this workspace's ceiling\./
const RUNS_PAUSED =
  "No run starts until hortus is resumed, and a run already in progress ends as failed. A run that was due in the meantime starts once after resuming."

await run(
  "ss-block",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const alice = await t.addUser(A, "alice")
    const G = (await t.api(A, "POST", "/api/groups", { name: "team" })).body.id
    await t.api(A, "PUT", `/api/groups/${G}/members/${me.id}`, { isAdmin: true })
    await t.api(A, "PUT", `/api/groups/${G}/members/${alice}`, { isAdmin: false })
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "team-ws", ownerKind: "group", ownerId: G })).body.id
    const day = new Date().toISOString().slice(0, 10)
    t.db((db) => {
      seedSchedule(db, { id: "sc_rep", workspaceId: wid, userId: me.id, name: "Weekly report" })
      seedSession(db, {
        id: "s_plan",
        workspaceId: wid,
        userId: alice,
        title: "Report",
        status: "awaiting_approval",
        events: [
          ["plan", "user_msg", { text: "Refresh the report", userId: alice, attachmentIds: [] }],
          ["plan", "tool_call", { callId: "p1", name: "submit_plan", args: { markdown: PLAN, credentials: [], mcp_servers: [] } }],
        ],
        approval: {
          kind: "plan_to_execution",
          payload: { callId: "p1", planMd: PLAN, credentialIds: [], mcpServerIds: [], review: { warnings: [], taintedOrigin: false } },
        },
      })
      seedSession(db, {
        id: "s_wait",
        workspaceId: wid,
        userId: alice,
        title: "Idle",
        events: [
          ["plan", "user_msg", { text: "Hello", userId: alice, attachmentIds: [] }],
          ["plan", "assistant_msg", { text: "What should I look at?" }],
        ],
      })
    })
    const B = await t.page()
    await t.login(B, "alice", USER_PW)
    const text = async (locator) => (await locator.innerText()).replace(/\s+/g, " ").trim()
    const notice = (page, title) => page.locator("#main div", { has: page.getByText(title, { exact: true }) }).last()

    await B.goto(`${t.BASE}/settings/admin/spending`)
    await B.waitForURL(/\/settings\/profile$/)
    assert((await B.getByRole("link", { name: "Spending & pause" }).count()) === 0, "a member should not see the admin section")
    for (const [path, body] of [
      ["limits", { globalDailyUsd: 5 }],
      ["paused", { paused: true }],
    ]) {
      const r = await t.api(B, "PUT", `/api/admin/${path}`, body)
      assert(r.status === 403, `a member should not be able to call /api/admin/${path}, got ${r.status}`)
    }

    await A.goto(`${t.BASE}/settings/admin/users`)
    await A.getByRole("link", { name: "Spending & pause" }).click()
    await A.getByRole("heading", { name: "Spending & pause", level: 1 }).waitFor()
    const limit = A.getByLabel("Server-wide daily limit")
    const start = await limit.inputValue()
    const setLimit = async (value) => {
      await limit.fill(value)
      await limit.press("Enter")
    }
    for (const bad of ["0", "-5"]) {
      await setLimit(bad)
      await A.getByRole("alert").filter({ hasText: "The server-wide daily limit must be greater than zero." }).waitFor()
      assert((await limit.getAttribute("aria-invalid")) === "true", `"${bad}" should mark the limit invalid`)
      assert(String((await t.api(A, "GET", "/api/snapshot")).body.admin.globalDailyUsd) === start, `"${bad}" should not change the limit`)
    }
    await setLimit("25")
    await A.getByText("Saved", { exact: true }).first().waitFor()
    await A.getByText("$0.00 of $25.00").waitFor()
    assert((await t.api(A, "GET", "/api/snapshot")).body.admin.globalDailyUsd === 25, "the new limit should be saved")
    assert(
      (await limit.getAttribute("aria-invalid")) !== "true" && (await limit.evaluate((el) => el === document.activeElement)),
      "after saving, the field should be valid and keep the focus",
    )

    await B.goto(`${t.BASE}/w/${wid}/s/s_plan`)
    const approve = B.getByRole("button", { name: "Approve and start" })
    await approve.waitFor()
    assert((await approve.isEnabled()) && (await B.getByText("The plan can't be approved right now").count()) === 0, "with no block the plan can be approved")

    const B3 = await B.context().newPage()
    await B3.goto(`${t.BASE}/w/${wid}/s/s_wait`)
    const direct = B3.getByRole("button", { name: "Start working without a plan" })
    await direct.waitFor()
    assert(await direct.isEnabled(), "with no block the agent can start working without a plan")

    const pause = A.getByRole("switch", { name: "Pause hortus" })
    const sure = A.getByRole("alertdialog")
    await pause.click()
    assert(
      (await text(sure)).includes(
        "No model requests or new runs start while it is paused. A session someone is working in stops at its next step and can be continued after resuming. A scheduled run in progress ends as failed and can't be continued.",
      ),
      `pausing should say what happens, got: ${await text(sure)}`,
    )
    await sure.getByRole("button", { name: "Cancel" }).click()
    await sure.waitFor({ state: "detached" })
    assert(
      !(await pause.isChecked()) &&
        (await t.api(A, "GET", "/api/snapshot")).body.serverBlock === null &&
        (await pause.evaluate((el) => el === document.activeElement)),
      "cancelling should leave hortus running and return focus to the switch",
    )
    await pause.click()
    await sure.getByRole("button", { name: "Pause hortus" }).click()
    await A.getByText("hortus is paused", { exact: true }).first().waitFor()
    assert(await pause.isChecked(), "the switch should show that hortus is paused")
    const here = notice(A, "No agent can work right now")
    assert((await text(here)) === `No agent can work right now ${PAUSED}`, `the admin page while paused: ${await text(here)}`)
    await notice(B3, "The agent can't continue right now").waitFor()
    assert(
      (await direct.isDisabled()) && (await text(B3.locator(`[id="${await direct.getAttribute("aria-describedby")}"]`))).includes(PAUSED),
      "Start working without a plan should be disabled while paused, pointing at the reason",
    )

    const card = notice(B, "The plan can't be approved right now")
    await card.waitFor()
    assert((await text(card)) === `The plan can't be approved right now ${PAUSED}`, `the plan card while paused, for a member: ${await text(card)}`)
    assert(await approve.isDisabled(), "Approve and start should be disabled while hortus is paused")
    assert(
      (await text(B.locator(`[id="${await approve.getAttribute("aria-describedby")}"]`))).includes(PAUSED),
      "the disabled button should point at the reason",
    )
    assert(await B.getByRole("button", { name: "Request changes" }).isEnabled(), "Request changes should stay available")
    const refused = await t.api(B, "POST", `/api/approvals/a_s_plan/decide`, { decision: "approve" })
    console.log(`approve while paused: ${refused.status} ${JSON.stringify(refused.body)}`)

    const B2 = await B.context().newPage()
    await B2.goto(`${t.BASE}/w/${wid}/schedules`)
    const runs = notice(B2, "Scheduled runs can't go ahead right now")
    await runs.waitFor()
    assert((await text(runs)) === `Scheduled runs can't go ahead right now ${PAUSED} ${RUNS_PAUSED}`, `Schedules while paused: ${await text(runs)}`)

    const A2 = await A.context().newPage()
    await A2.goto(`${t.BASE}/w/${wid}/new`)
    const fresh = notice(A2, "New sessions can't start right now")
    assert(
      (await text(fresh)) === `New sessions can't start right now ${PAUSED} Resume in Admin settings`,
      `new session while paused, for a System Admin: ${await text(fresh)}`,
    )
    await fresh.getByRole("link", { name: "Resume in Admin settings" }).click()
    await A2.waitForURL(/\/settings\/admin\/spending$/)
    await A2.getByRole("switch", { name: "Pause hortus" }).click()
    await A2.getByText("hortus is running again", { exact: true }).first().waitFor()

    await card.waitFor({ state: "detached" })
    await runs.waitFor({ state: "detached" })
    assert(await approve.isEnabled(), "once hortus is resumed the plan can be approved again, without a reload")
    await A.waitForFunction(() => document.querySelector("#g-paused")?.getAttribute("aria-checked") === "false")
    assert(
      (await here.count()) === 0 && (await A.getByRole("alertdialog").count()) === 0 && (await direct.isEnabled()),
      "resuming needs no confirmation and clears the notices",
    )

    t.db((db) => db.prepare("INSERT INTO usage_daily (day, bucket, tokens, usd) VALUES (?, 'global', 0, 100)").run(day))
    await setLimit("30")
    await A.getByText("$100.00 of $30.00").waitFor()
    assert(
      SERVER.test((await text(here)).replace("No agent can work right now ", "")) && (await here.getByRole("link").count()) === 0,
      `the admin page at the server limit: ${await text(here)}`,
    )
    await card.waitFor()
    assert(
      SERVER.test((await text(card)).replace("The plan can't be approved right now ", "")) &&
        !/Admin settings/.test(await text(card)) &&
        (await approve.isDisabled()),
      `the plan card at the server limit, for a member: ${await text(card)}`,
    )
    await runs.waitFor()
    assert(
      SERVER.test((await text(runs)).replace("Scheduled runs can't go ahead right now ", "")) &&
        (await text(runs)).endsWith("A run that starts before then ends as failed."),
      `Schedules at the server limit: ${await text(runs)}`,
    )
    await A2.goto(`${t.BASE}/w/${wid}/s/s_plan`)
    const mine = notice(A2, "The plan can't be approved right now")
    await mine.getByRole("link", { name: "Raise the limit in Admin settings" }).click()
    await A2.waitForURL(/\/settings\/admin\/spending$/)
    await A2.getByLabel("Server-wide daily limit").fill("500")
    await A2.getByLabel("Server-wide daily limit").press("Enter")
    await card.waitFor({ state: "detached" })
    await runs.waitFor({ state: "detached" })
    assert(await approve.isEnabled(), "once the limit is raised the plan can be approved again, without a reload")

    t.db((db) => db.prepare("INSERT INTO usage_daily (day, bucket, tokens, usd) VALUES (?, ?, 0, 100)").run(day, `workspace:${wid}`))
    await t.api(A, "PATCH", "/api/sessions/s_plan", { title: "Report again" })
    await runs.waitFor()
    assert(
      CEILING.test((await text(runs)).replace("Scheduled runs can't go ahead right now ", "")) &&
        (await text(runs)).endsWith("A run that starts before then ends as failed."),
      `Schedules at the workspace limit, budget at its ceiling, for a member: ${await text(runs)}`,
    )
    await card.waitFor()
    await A2.goto(`${t.BASE}/w/${wid}/schedules`)
    const theirs = notice(A2, "Scheduled runs can't go ahead right now")
    await theirs.waitFor()
    const budgets = theirs.getByRole("link", { name: "Open Budgets & limits" })
    assert((await budgets.getAttribute("href")) === `/settings/workspace/${wid}/budgets`, "a System Admin should get a link to the workspace's budgets")
    await t.api(A, "PATCH", `/api/workspaces/${wid}`, { maxDailyUsd: 500 })
    await runs.getByText(/a Workspace Admin can raise it/).waitFor()
    assert(
      WORKSPACE.test((await text(runs)).replace("Scheduled runs can't go ahead right now ", "")) && (await runs.getByRole("link").count()) === 0,
      `Schedules at the workspace limit with room under the ceiling, for a member: ${await text(runs)}`,
    )
    assert((await budgets.count()) === 1, "the System Admin keeps the link")

    const hers = (await t.api(B, "POST", "/api/workspaces", { name: "hers", ownerKind: "user", ownerId: alice })).body.id
    t.db((db) => db.prepare("INSERT INTO usage_daily (day, bucket, tokens, usd) VALUES (?, ?, 0, 100)").run(day, `workspace:${hers}`))
    await B3.goto(`${t.BASE}/w/${hers}/new`)
    const own = notice(B3, "New sessions can't start right now")
    await own.waitFor()
    assert(
      CEILING.test((await text(own)).replace("New sessions can't start right now ", "")) && (await own.getByRole("link").count()) === 0,
      `a Workspace Admin whose budget is at its ceiling: ${await text(own)}`,
    )
    await t.api(A, "PATCH", `/api/workspaces/${hers}`, { maxDailyUsd: 500 })
    await own.getByText(/a Workspace Admin can raise it/).waitFor()
    await own.getByRole("link", { name: "Open Budgets & limits" }).click()
    await B3.waitForURL(new RegExp(`/settings/workspace/${hers}/budgets$`))
    await B3.getByLabel("Daily budget").fill("200")
    await B3.getByLabel("Daily budget").press("Enter")
    await B3.getByText("Saved", { exact: true }).first().waitFor()
    await B3.goto(`${t.BASE}/w/${hers}/new`)
    await B3.getByLabel("Message to hortus").waitFor()
    assert((await own.count()) === 0, "raising the budget should clear the notice")
    t.db((db) => db.prepare("DELETE FROM usage_daily WHERE bucket = ?").run(`workspace:${wid}`))
    await t.api(A, "PATCH", "/api/sessions/s_plan", { title: "Report" })
    await card.waitFor({ state: "detached" })
    t.model.push(say("The report is refreshed."))
    await approve.click()
    await B.getByText("Plan approved. The agent is starting.").first().waitFor()
  },
  { model: true },
)
