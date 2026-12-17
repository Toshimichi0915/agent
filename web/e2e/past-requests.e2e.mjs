import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

const hoursAgo = (hours) => new Date(Date.now() - hours * 3_600_000).toISOString()
const PLAN = "## Summary\nAdd a **rate limit** to `POST /v1/sync`.\n\n## Actions\n1. Edit `src/app.ts`.\n"

await run("past-req", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const create = async (path, body) => {
    const r = await t.api(A, "POST", path, body)
    assert(r.status < 300, `could not create ${path}: ${JSON.stringify(r)}`)
    return r.body.id
  }
  const wid = await create("/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })
  const credential = await create("/api/credentials", {
    scope: `user:${me.id}`,
    name: "deploy-key",
    description: "Deploys to staging",
    confidentiality: "PRIVATE",
    kind: "env",
    env: [{ key: "DEPLOY_TOKEN", value: "v", secret: true }],
    targetDomains: [],
    acl: [],
  })
  const said = (text) => ["plan", "user_msg", { text, userId: me.id, attachmentIds: [] }]
  const closed = (status, hours, kind, payload, record, reason = null) => ({
    kind,
    payload,
    status,
    reason,
    created: hoursAgo(hours + 1),
    decided_at: hoursAgo(hours),
    decided_by_user_id: status === "voided" ? null : me.id,
    record: record && { items: [], edits: {}, ...record },
  })
  const item = { id: credential, kind: "credential", name: "deploy-key", description: "Deploys to staging", detail: "DEPLOY_TOKEN", credentialKind: "env" }
  const gone = { id: "crd_gone", kind: "credential", name: "old-key", description: "", detail: "OLD_TOKEN", credentialKind: "env" }
  const read = { accesses: [], workspaceFiles: true, autoLoaded: { files: [], listed: [], skills: 0 } }
  t.db((db) =>
    db.transaction(() => {
      const session = (id, title, approval, after = []) => {
        const call = [
          "plan",
          "tool_call",
          { callId: approval.payload.callId, name: approval.payload.toolName ?? approval.kind, args: approval.payload.args ?? {} },
        ]
        seedSession(db, { id, workspaceId: wid, userId: me.id, title, events: [said("Go"), call, ...after], approval })
      }
      session(
        "s_plan",
        "Limit the sync endpoint",
        closed(
          "approved",
          1,
          "plan_to_execution",
          { callId: "p1", planMd: PLAN, credentialIds: [credential, "crd_gone"], mcpServerIds: [] },
          { items: [item, gone], edits: { planMd: `${PLAN}2. Add a test.`, credentialIds: [credential] }, read },
        ),
        Array.from({ length: 300 }, (_, i) => said(`Follow-up ${i}`)),
      )
      session(
        "s_safety",
        "Clean up the branch",
        closed(
          "rejected",
          2,
          "classifier_override",
          { callId: "c1", toolName: "Bash", args: { command: "git push --force origin main" }, reason: "Rewrites history." },
          {},
        ),
      )
      session(
        "s_cancelled",
        "Read the guide",
        closed("voided", 3, "rollback_to_plan", { callId: "r1", reason: "The API changed." }, { cancelled: { error: "", sessionEnded: true, userId: me.id } }),
      )
      session("s_old", "From before", closed("approved", 4, "add_credential", { callId: "a1", credentialId: credential, reason: "To deploy." }, null))
      for (let i = 0; i < 60; i++)
        session(`s_more${i}`, `Routine ${i}`, closed("rejected", 100 + i, "rollback_to_plan", { callId: "r", reason: `Routine reason ${i}` }, {}, "Keep going"))
    })(),
  )

  const rows = A.locator("#main button[aria-haspopup=dialog]")
  const count = A.locator("#main").getByRole("status").filter({ hasText: "request" })
  const sheet = A.getByRole("dialog")
  const focusedId = () => A.evaluate(() => document.activeElement?.id)
  const focusReaches = (id, message) =>
    A.waitForFunction((want) => document.activeElement?.id === want, id, { timeout: 3000 }).catch(async () =>
      assert(false, `${message}; focus is on "${await A.evaluate(() => document.activeElement?.outerHTML.slice(0, 120))}"`),
    )

  await A.goto(`${t.BASE}/inbox`)
  await A.getByRole("tab", { name: "Past requests" }).click()
  await A.waitForURL(`${t.BASE}/inbox/requests`)
  await count.getByText("64 requests", { exact: true }).waitFor()
  assert((await rows.count()) === 50, `the first 50 requests should be listed, got ${await rows.count()}`)
  assert(/Plan · Approved with changes by admin/.test(await rows.first().innerText()), `the newest decision comes first, got ${await rows.first().innerText()}`)

  await rows.first().click()
  await sheet.getByRole("heading", { name: "Plan" }).first().waitFor()
  await sheet.getByText("admin edited the plan before approving").waitFor()
  await sheet.getByText("Add a test.").waitFor()
  await sheet.getByRole("tab", { name: "Agent's original" }).click()
  await sheet.getByText("Add a test.").waitFor({ state: "detached" })
  const access = async (name) => (await sheet.getByRole("listitem").filter({ hasText: name }).innerText()).replace(/\s+/g, " ")
  assert(/Given$/.test(await access("deploy-key")), `a credential the approver left ticked should read as given, got ${await access("deploy-key")}`)
  assert(/Deleted since then\. Not given$/.test(await access("old-key")), `a deleted, unticked credential should say so, got ${await access("old-key")}`)
  await A.keyboard.press("Escape")
  await sheet.waitFor({ state: "detached" })
  await focusReaches("past-request-a_s_plan", "closing a request should return focus to its row")
  assert(new URL(A.url()).search === "", `closing a request should leave a clean address, got ${A.url()}`)

  await A.getByRole("searchbox", { name: "Search past requests" }).pressSequentially("force origin")
  await count.getByText("1 of 64 requests", { exact: true }).waitFor()
  await rows.first().click()
  await sheet.getByText("git push --force origin main").waitFor()
  await sheet.getByText("The action was not run.").waitFor()
  await A.reload()
  await sheet.getByText("git push --force origin main").waitFor()
  await sheet.getByRole("button", { name: "Close" }).click()
  await sheet.waitFor({ state: "detached" })
  assert((await A.getByRole("searchbox").inputValue()) === "force origin", "a reload should keep the search")
  await A.getByRole("button", { name: "Clear filters" }).click()
  await count.getByText("64 requests", { exact: true }).waitFor()
  assert((await A.evaluate(() => document.activeElement?.getAttribute("type"))) === "search", "clearing the filters should move focus to the search box")

  await A.getByLabel("Outcome").selectOption("Cancelled")
  await count.getByText("1 of 64 requests", { exact: true }).waitFor()
  await rows.first().click()
  await sheet.getByText("admin aborted the session.").waitFor()
  await A.keyboard.press("Escape")
  await sheet.waitFor({ state: "detached" })
  await A.getByLabel("Outcome").selectOption("Any outcome")
  await A.getByLabel("Type of request").selectOption("Credentials")
  await count.getByText("1 of 64 requests", { exact: true }).waitFor()
  await rows.first().click()
  await sheet.getByText("Part of this record is missing").waitFor()
  assert((await sheet.getByText("Given", { exact: true }).count()) === 0, "an incomplete record should not claim what was given")
  await A.keyboard.press("Escape")
  await sheet.waitFor({ state: "detached" })
  await A.getByRole("button", { name: "Clear filters" }).click()

  await A.getByRole("button", { name: "Show 14 more" }).click()
  await A.waitForFunction(() => document.querySelectorAll("#main button[aria-haspopup=dialog]").length === 64)
  const last = rows.last()
  const lastId = await last.getAttribute("id")
  await last.click()
  await sheet.getByRole("link", { name: "Show in the conversation" }).click()
  await A.waitForURL(/\/w\/[^/]+\/s\/s_more59$/)
  await A.waitForFunction(() => document.activeElement?.getAttribute("data-request") === "a_s_more59")
  await A.goBack()
  await sheet.waitFor()
  await A.keyboard.press("Escape")
  await sheet.waitFor({ state: "detached" })
  await focusReaches(lastId, "a request far down the list should get focus back after visiting its conversation")

  let showList
  const held = new Promise((resolve) => (showList = resolve))
  const slow = (route) => held.then(() => route.continue())
  await A.route("**/api/approvals?*", slow)
  await A.goto(`${t.BASE}/inbox/requests?request=a_s_safety`)
  await sheet.getByText("git push --force origin main").waitFor()
  await A.keyboard.press("Escape")
  await sheet.waitFor({ state: "detached" })
  showList()
  await focusReaches("past-request-a_s_safety", "a request closed before the list has loaded should get focus once it is listed")
  await A.unroute("**/api/approvals?*", slow)

  await A.goto(`${t.BASE}/w/${wid}/s/s_plan?request=a_s_plan`)
  await A.waitForFunction(() => document.activeElement?.getAttribute("data-request") === "a_s_plan")
  const card = A.locator("[data-request=a_s_plan]")
  await card.getByText("admin edited the plan before approving").waitFor()
  await A.waitForFunction(() => {
    const top = document.querySelector("[data-request=a_s_plan]").getBoundingClientRect().top
    return top >= 0 && top < innerHeight / 2
  })
  assert(new URL(A.url()).search === "", "the request should leave the address once it was shown")
  await card.getByRole("button", { name: /^Plan/ }).click()
  await card.getByText("admin edited the plan before approving").waitFor({ state: "detached" })

  await A.getByRole("button", { name: "Details" }).click()
  await sheet.getByRole("button", { name: /^Plan/ }).click()
  await sheet.waitFor({ state: "detached" })
  await A.waitForFunction(() => document.activeElement?.getAttribute("data-request") === "a_s_plan")
  await card.getByText("admin edited the plan before approving").waitFor()

  await A.setViewportSize({ width: 380, height: 800 })
  for (const path of ["/inbox/requests", "/inbox/requests?request=a_s_plan", `/w/${wid}/s/s_plan?request=a_s_plan`]) {
    await A.goto(`${t.BASE}${path}`)
    await A.getByText(path.includes("request=") ? "admin edited the plan before approving" : "64 requests").waitFor()
    const wider = await A.evaluate(() => document.documentElement.scrollWidth - innerWidth)
    assert(wider <= 0, `${path} should fit a 380 px wide screen, but is ${wider} px too wide`)
  }

  await A.goto(`${t.BASE}/inbox/requests?outcome=nope&type=nope&show=many`)
  await count.getByText("64 requests", { exact: true }).waitFor()

  await A.goto(`${t.BASE}/inbox/requests?request=a_missing`)
  await sheet.getByText("Its workspace was deleted, or you can't open it.").waitFor()
  assert((await focusedId()) !== undefined, "the panel should open for a link to a request that is gone")
})
