import { bash, say } from "./fake-model.mjs"
import { ADMIN_PW, assert, run } from "./lib.mjs"

await run(
  "add-budget",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "budget-e2e", ownerKind: "user", ownerId: me.id })).body.id
    const main = A.locator("#main")
    const composer = A.getByLabel("Message to hortus")
    const reply = (text) => A.locator(".md").getByText(text).first().waitFor({ timeout: 60000 })
    const dialog = A.getByRole("dialog")
    const banner = main.getByText("Budget almost used up")
    let sid = ""
    const seed = async (sql) => {
      t.db((db) => db.prepare(`UPDATE sessions SET ${sql} WHERE id = ?`).run(sid))
      assert((await t.api(A, "PATCH", `/api/sessions/${sid}`, { title: "Budget test" })).status === 200, "could not rename the session")
    }

    await A.goto(`${t.BASE}/w/${wid}/new`)
    await A.getByRole("button", { name: /How to start/ }).click()
    await A.getByRole("menuitemradio", { name: /Start working/ }).click()
    t.model.push(say("Hello."))
    await composer.fill("Hi")
    await composer.press("Enter")
    await A.waitForURL(/\/s\//)
    sid = A.url().split("/s/")[1]
    await reply("Hello.")

    await seed("usage_usd = 4.3, budget_usd = 5")
    await banner.waitFor()
    await main.getByText("$4.30 of $5.00 used. Your next turn stops when it runs out.").waitFor()
    await main.getByRole("button", { name: "Dismiss warning" }).click()
    await banner.waitFor({ state: "hidden" })
    assert(await A.evaluate(() => document.activeElement !== document.body), "focus should not be lost when the warning is dismissed")

    let release = () => {}
    t.model.push({ ...bash("echo slow"), until: new Promise((done) => (release = done)) }, say("All done."))
    await composer.fill("Run it")
    await composer.press("Enter")
    await main.getByText("Working", { exact: true }).first().waitFor()
    await A.getByRole("button", { name: "Session actions" }).click()
    await A.getByRole("menuitem", { name: "Add budget" }).click()
    await dialog.getByText("The agent is working. It keeps going with the new budget, so there's no need to stop it.").waitFor()
    await dialog.getByRole("button", { name: "Add $1", exact: true }).click()
    assert((await dialog.getByLabel("Budget to add (USD)").inputValue()) === "1.00", "a quick amount should fill in the field")
    await dialog.getByText("New budget: $6.00.", { exact: false }).waitFor()
    await dialog.getByRole("button", { name: "Add", exact: true }).click()
    await dialog.waitFor({ state: "hidden" })
    await A.getByText("Budget added. The agent keeps working.", { exact: true }).waitFor()
    await main.getByText(/^\$\d+\.\d\d of \$6\.00 budget$/).waitFor()
    release()
    await reply("All done.")

    await seed("usage_usd = budget_usd - 0.00001")
    t.model.push(bash("echo over"), say("Picked up where I stopped."))
    await composer.fill("One more")
    await composer.press("Enter")
    await main.getByText("This session used up its budget").waitFor({ timeout: 60000 })
    await main.getByRole("button", { name: "Add budget", exact: true }).click()
    await dialog.getByText("The agent stopped when it ran out of budget. Add more to let it continue.").waitFor()
    await dialog.getByLabel("Budget to add (USD)").fill("0")
    await dialog.getByRole("button", { name: "Add and continue" }).click()
    await dialog.getByText(/^Add at least \$0\.01\./).waitFor()
    await dialog.getByLabel("Budget to add (USD)").fill("2")
    await dialog.getByRole("button", { name: "Add and continue" }).click()
    await dialog.waitFor({ state: "hidden" })
    await reply("Picked up where I stopped.")
    await main.getByText("Continue where you left off.").waitFor()
    assert((await main.getByText("This session used up its budget").count()) === 0, "the limit notice should go away after adding budget")
    assert(await A.evaluate(() => document.activeElement !== document.body), "focus should not be lost after the dialog closes")
  },
  { model: true, vm: true },
)
