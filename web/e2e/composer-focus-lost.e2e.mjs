import { ADMIN_PW, assert, run } from "./lib.mjs"

await run(
  "u4-cfocus",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
    const where = () => A.evaluate(() => (document.activeElement === document.body ? "the page body" : document.activeElement?.outerHTML.slice(0, 80)))
    const lost = []

    await A.goto(`${t.BASE}/w/${wid}/new`)
    await A.getByLabel("Files to attach").setInputFiles([
      { name: "a.txt", mimeType: "text/plain", buffer: Buffer.from("a") },
      { name: "b.txt", mimeType: "text/plain", buffer: Buffer.from("b") },
    ])
    await A.getByRole("button", { name: "Remove attachment a.txt" }).press("Enter")
    await A.getByRole("button", { name: "Remove attachment a.txt" }).waitFor({ state: "detached" })
    await A.waitForTimeout(300)
    if (await A.evaluate(() => document.activeElement === document.body))
      lost.push(`after removing an attachment with its "Remove attachment" button, focus is on ${await where()}`)

    t.model.push({ text: "Still thinking.", delayMs: 30000 })
    const composer = A.getByLabel("Message to hortus")
    await composer.fill("Look into the flaky test")
    await composer.press("Enter")
    await A.waitForURL(/\/s\//)
    const stop = A.getByRole("button", { name: "Stop the agent (Esc)" })
    await stop.waitFor({ timeout: 60000 })
    await stop.press("Enter")
    await A.getByText("Waiting for you", { exact: true }).first().waitFor({ timeout: 30000 })
    await A.waitForTimeout(500)
    if (await A.evaluate(() => document.activeElement === document.body)) lost.push(`after pressing the "Stop the agent" button, focus is on ${await where()}`)

    assert(!lost.length, `a composer button that disappears after it is used drops keyboard focus to the start of the page:\n  ${lost.join("\n  ")}`)
  },
  { model: true, vm: true },
)
