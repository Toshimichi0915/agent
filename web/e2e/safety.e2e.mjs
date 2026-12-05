import { bash, say } from "./fake-model.mjs"
import { ADMIN_PW, assert, run } from "./lib.mjs"

await run(
  "ss-safe",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "safety-e2e", ownerKind: "user", ownerId: me.id })).body.id
    assert((await t.api(A, "PATCH", `/api/workspaces/${wid}`, { alwaysEnableSafetyChecks: true })).status === 200, "could not turn on safety checks")
    const main = A.locator("#main")
    const composer = A.getByLabel("Message to hortus")
    const reply = (text) => A.locator(".md").getByText(text).first().waitFor({ timeout: 60000 })
    const card = A.locator("section", { has: A.getByRole("heading", { name: "Paused by a safety check" }) })
    const denied = () => t.model.push(bash("rm -rf build"), bash("rm -rf build"), bash("rm -rf build"))
    t.model.state.deny = /rm -rf/
    t.model.state.denyReason = "Deleting the build folder was not part of the request."

    await A.goto(`${t.BASE}/w/${wid}/new`)
    await A.getByRole("button", { name: /How to start/ }).click()
    await A.getByRole("menuitemradio", { name: /Start working/ }).click()
    t.model.push(bash("echo checked-ok"))
    denied()
    await composer.fill("List the project files")
    await composer.press("Enter")
    await A.waitForURL(/\/s\//)
    await main.getByText("Safety checks on").waitFor()
    await card.getByRole("button", { name: "Keep it blocked and continue" }).waitFor({ timeout: 60000 })
    await main.getByText("Paused for safety", { exact: true }).first().waitFor()
    await card.locator("pre", { hasText: "rm -rf build" }).waitFor()
    await card.getByText("Deleting the build folder was not part of the request.").waitFor()
    assert(
      (await main
        .getByRole("button", { name: /Tried to run rm -rf build/ })
        .getByText("Blocked by safety check")
        .count()) === 3,
      "three blocked commands should be listed",
    )
    await main.getByRole("button", { name: /Ran echo checked-ok/ }).click()
    await main.getByText("Passed the safety check").waitFor()
    assert(await composer.isDisabled(), "the composer should be disabled while the session is paused")
    await main.getByText("The session is paused until someone decides the safety check above.").waitFor()

    t.model.push(say("Understood, I will leave the build folder alone."))
    await card.getByRole("button", { name: "Keep it blocked and continue" }).click()
    await reply("Understood, I will leave the build folder alone.")
    await main.getByText(/Paused by a safety check\s*· Kept blocked by admin/).waitFor()

    denied()
    await composer.fill("Please do remove it")
    await composer.press("Enter")
    const allow = card.getByRole("button", { name: "Allow this once" })
    await allow.waitFor({ timeout: 60000 })
    t.model.push(say("The build folder is gone."))
    await allow.click()
    await reply("The build folder is gone.")
    await main.getByRole("button", { name: /Ran rm -rf build Allowed once by admin/ }).waitFor()
    await main.getByText(/Paused by a safety check\s*· Allowed once by admin/).waitFor()

    t.model.push({ ...say("That was an expensive answer."), inputTokens: 2_000_000 })
    await composer.fill("Summarize everything")
    await composer.press("Enter")
    await reply("That was an expensive answer.")
    await main.getByText("This session used up its budget").waitFor()
    await main.getByRole("button", { name: "Add budget or turns" }).click()
    const dialog = A.getByRole("dialog")
    assert((await dialog.getByLabel("Budget to add (USD)").inputValue()) === "5", "the budget field should suggest the default budget")
    await dialog.getByLabel("Turns to add").fill("10")
    await dialog.getByRole("button", { name: "Add", exact: true }).click()
    await dialog.waitFor({ state: "hidden" })
    await main.getByText(/of \$10\.00 · \d+ of 60 turns/).waitFor()
    assert((await main.getByText("This session used up its budget").count()) === 0, "the cap notice should go away after extending")
    t.model.push(say("Continuing after the top-up."))
    await composer.fill("Go on")
    await composer.press("Enter")
    await reply("Continuing after the top-up.")

    const first = A.url().split("/s/")[1]
    t.model.push({ ...say("This reply never arrives."), delayMs: 120000 })
    await composer.fill("Take your time")
    await composer.press("Enter")
    await main.getByText("Working", { exact: true }).first().waitFor()
    while (t.model.pending()) await A.waitForTimeout(100)
    const second = (
      await t.api(A, "POST", `/api/workspaces/${wid}/sessions`, {
        text: "Second task",
        attachmentIds: [],
        entryMode: "plan",
        credentialIds: [],
        mcpServerIds: [],
      })
    ).body.id
    await A.goto(`${t.BASE}/w/${wid}/s/${second}`)
    await main.getByText("Queued: every sandbox is busy. This starts by itself as soon as another session finishes.").waitFor()
    await main.getByText("Queued", { exact: true }).first().waitFor()
    t.model.push(say("The second task is done."))
    assert((await t.api(A, "POST", `/api/sessions/${first}/interrupt`)).status === 200, "could not interrupt the first session")
    await reply("The second task is done.")
  },
  { model: true, vm: true, config: { vm: { mem_mb: 1024, scratch_mb: 1024, max_concurrent: 1 } } },
)
