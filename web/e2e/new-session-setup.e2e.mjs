import { ADMIN_PW, assert, run, USER_PW } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run("ss-setup", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const workspace = async (name) => (await t.api(A, "POST", "/api/workspaces", { name, ownerKind: "user", ownerId: me.id })).body.id
  const one = await workspace("one")
  const two = await workspace("two")
  const token = async (name, key) => {
    const id = (
      await t.api(A, "POST", "/api/credentials", {
        scope: "global",
        kind: "env",
        name,
        description: "",
        confidentiality: "PRIVATE",
        acl: [{ kind: "user", id: me.id }],
        targetDomains: [],
        env: [{ key, value: "x", secret: true }],
      })
    ).body.id
    await t.api(A, "PUT", `/api/workspaces/${one}/resources/credential/${id}`)
    return id
  }
  const kept = await token("kept-token", "KEPT")
  const dropped = await token("dropped-token", "DROPPED")
  t.db((db) =>
    seedSession(db, { id: "s_made", workspaceId: one, userId: me.id, events: [["execution", "user_msg", { text: "Made", userId: me.id, attachmentIds: [] }]] }),
  )

  const composer = A.getByLabel("Message to hortus")
  const go = async (path) => {
    await A.evaluate((url) => {
      history.pushState({}, "", url)
      dispatchEvent(new PopStateEvent("popstate"))
    }, path)
  }
  const fresh = async (wid) => {
    await go(`/w/${wid}/schedules`)
    await A.getByRole("heading", { name: "Schedules", level: 1 }).waitFor()
    await go(`/w/${wid}/new`)
    await A.getByRole("heading", { name: "What should hortus work on?" }).waitFor()
    await A.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Message to hortus")
  }
  const state = async () => {
    const how = await A.getByRole("button", { name: /How to start/ }).getAttribute("aria-label")
    const access = (await A.getByRole("button", { name: /Credentials and connectors/ }).count())
      ? await A.getByRole("button", { name: /Credentials and connectors/ }).getAttribute("aria-label")
      : "no picker"
    return `${how} | ${access} | ${await composer.inputValue()}`
  }

  await A.goto(`${t.BASE}/w/${one}/new`)
  await A.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Message to hortus")
  await A.keyboard.type("Bump")
  assert((await composer.inputValue()) === "Bump", "typing into an empty composer should work as before")
  await A.getByRole("button", { name: /How to start/ }).click()
  await A.getByRole("menuitemradio", { name: /Start working/ }).click()
  await A.getByRole("button", { name: /Credentials and connectors/ }).click()
  await A.getByRole("dialog").getByText("kept-token").click()
  await A.getByRole("dialog").getByText("dropped-token").click()
  await A.keyboard.press("Escape")
  const chosen = "How to start: Start working | Credentials and connectors: 2 selected | Bump"
  assert((await state()) === chosen, `setup: ${await state()}`)

  await fresh(one)
  assert((await state()) === chosen, `the start mode and the selection should survive leaving the page, got: ${await state()}`)
  await A.keyboard.type(" lodash")
  assert((await composer.inputValue()) === "Bump lodash", `typing on should continue at the end of the draft, got "${await composer.inputValue()}"`)

  await fresh(two)
  assert((await state()) === "How to start: Plan first | no picker | ", `another workspace should start blank, got: ${await state()}`)
  await composer.fill("Other task")
  await fresh(one)
  assert(
    (await state()) === "How to start: Start working | Credentials and connectors: 2 selected | Bump lodash",
    `each workspace should keep its own setup, got: ${await state()}`,
  )

  await t.api(A, "DELETE", `/api/workspaces/${one}/resources/credential/${dropped}`)
  await fresh(one)
  await A.getByRole("button", { name: "Credentials and connectors: 1 selected" }).waitFor()

  let sent = null
  const refuse = (route) =>
    route.request().method() === "POST"
      ? route.fulfill({
          status: 500,
          contentType: "application/json",
          body: JSON.stringify({ error: { code: "internal_error", message: "Something broke." } }),
        })
      : route.continue()
  const accept = (route) => {
    if (route.request().method() !== "POST") return route.continue()
    sent = route.request().postDataJSON()
    return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ id: "s_made" }) })
  }
  await A.route("**/api/workspaces/*/sessions", refuse)
  await composer.press("Enter")
  await A.getByText("Something broke.").first().waitFor()
  await A.unroute("**/api/workspaces/*/sessions", refuse)
  assert(
    (await state()) === "How to start: Start working | Credentials and connectors: 1 selected | Bump lodash",
    `a failed start should keep the setup, got: ${await state()}`,
  )

  await A.route("**/api/workspaces/*/sessions", accept)
  await composer.press("Enter")
  await A.waitForURL(/\/s\/s_made$/)
  await A.unroute("**/api/workspaces/*/sessions", accept)
  assert(
    sent.entryMode === "direct_execution" && JSON.stringify(sent.credentialIds) === JSON.stringify([kept]),
    `the start should send the mode and only the usable credential, got ${JSON.stringify(sent)}`,
  )
  await fresh(one)
  assert((await state()) === "How to start: Plan first | no picker | ", `a successful start should clear the setup, got: ${await state()}`)
  await fresh(two)
  assert(
    (await state()) === "How to start: Plan first | no picker | Other task",
    `starting in one workspace should not clear another's draft, got: ${await state()}`,
  )

  t.db((db) =>
    db.prepare("INSERT INTO usage_daily (day, bucket, tokens, usd) VALUES (?, ?, 0, 100)").run(new Date().toISOString().slice(0, 10), `workspace:${two}`),
  )
  await A.reload()
  const spent = (
    await A.locator("#main")
      .getByText(/Today's spending limit/)
      .innerText()
  )
    .replace(/\s+/g, " ")
    .trim()
  console.log(`spending limit: ${spent}`)
  assert(
    /^Today's spending limit for this workspace has been reached\. It resets at 00:00 UTC( \(.+ your time\))?, or a System Admin can raise this workspace's ceiling\. Open Budgets & limits$/.test(
      spent,
    ),
    `the spending limit notice should say what happens next, got: ${spent}`,
  )
  t.db((db) => db.prepare("UPDATE sessions SET workspace_id = ? WHERE id = 's_made'").run(two))
  await A.goto(`${t.BASE}/w/${two}/s/s_made`)
  await A.locator("#main").getByText("The agent can't continue right now").waitFor()
  await A.locator("#main").getByText(spent, { exact: true }).waitFor()

  const alice = await t.addUser(A, "alice")
  const B = await t.page()
  await t.login(B, "alice", USER_PW)
  const hers = (await t.api(B, "POST", "/api/workspaces", { name: "hers", ownerKind: "user", ownerId: alice })).body.id
  await t.api(A, "PUT", "/api/admin/paused", { paused: true })
  const paused = async (page, wid) => {
    await page.goto(`${t.BASE}/w/${wid}/new`)
    return (
      await page
        .locator("#main")
        .getByText(/hortus is paused/)
        .innerText()
    )
      .replace(/\s+/g, " ")
      .trim()
  }
  assert((await paused(B, hers)) === "hortus is paused by a System Admin.", `a member should be told hortus is paused, got: ${await paused(B, hers)}`)
  assert(
    (await paused(A, one)) === "hortus is paused by a System Admin. Resume in Admin settings",
    `a System Admin should be told where to resume, got: ${await paused(A, one)}`,
  )
  assert(await B.getByLabel("Message to hortus").isDisabled(), "the message box should be disabled while hortus is paused")
})
