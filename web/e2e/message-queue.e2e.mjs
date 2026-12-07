import { ADMIN_PW, assert, run } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run("msg-queue", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "queue-e2e", ownerKind: "user", ownerId: me.id })).body.id
  const bob = await t.addUser(A, "bob")
  t.db((db) => {
    seedSession(db, {
      id: "s_run",
      workspaceId: wid,
      userId: me.id,
      title: "Working",
      status: "running",
      events: [["plan", "user_msg", { text: "Look into the flaky test", userId: me.id, attachmentIds: [] }]],
    })
    db.prepare("INSERT INTO pending_messages (id, session_id, user_id, text, created) VALUES ('pm_bob', 's_run', ?, 'Bob wants logs too', ?)").run(
      bob,
      new Date().toISOString(),
    )
  })
  const composer = A.getByLabel("Message to hortus")
  const waitingList = A.getByRole("region", { name: "Messages waiting for the agent" })
  const queue = async (text) => {
    await composer.fill(text)
    await composer.press("Enter")
    await waitingList.getByText(text, { exact: true }).waitFor()
  }

  await A.goto(`${t.BASE}/w/${wid}/s/s_run`)
  await A.getByRole("button", { name: "Stop the agent (Esc)" }).waitFor()
  await waitingList.getByText("bob", { exact: true }).waitFor()
  assert((await waitingList.getByRole("button").count()) === 0, "someone else's waiting message should not offer Edit or Remove")

  await queue("Also check the docs")
  assert((await composer.inputValue()) === "", "the message box should be empty once a message is waiting")
  await A.getByText("2 messages waiting.").first().waitFor()

  await queue("Remove me")
  await waitingList.getByRole("button", { name: "Remove “Remove me”" }).click()
  await waitingList.getByText("Remove me", { exact: true }).waitFor({ state: "detached" })
  assert(await A.evaluate(() => document.activeElement !== document.body), "focus is lost after removing a waiting message")

  await queue("Edit me")
  await waitingList.getByRole("button", { name: "Edit “Edit me” in the message box" }).click()
  await waitingList.getByText("Edit me", { exact: true }).waitFor({ state: "detached" })
  assert((await composer.inputValue()) === "Edit me", `editing a waiting message should put it in the message box, found "${await composer.inputValue()}"`)
  assert(await composer.evaluate((el) => el === document.activeElement), "the message box should have focus after choosing Edit")

  await composer.fill("half-typed")
  await composer.press("Escape")
  await A.waitForTimeout(500)
  assert((await t.api(A, "GET", "/api/sessions/s_run")).body.session.status === "running", "Esc while typing a follow-up should not stop the agent")
  await A.getByRole("button", { name: "Stop the agent", exact: true }).click()
  await A.getByText("Waiting for you", { exact: true }).first().waitFor()
  await A.getByText("so it's back in the message box").first().waitFor()
  await A.waitForFunction(() => document.querySelector('[aria-label="Message to hortus"]')?.value === "Also check the docs\n\nhalf-typed")
  await waitingList.waitFor({ state: "detached" })
  const left = t.db((db) => db.prepare("SELECT id, returned FROM pending_messages ORDER BY rowid").all())
  assert(JSON.stringify(left) === JSON.stringify([{ id: "pm_bob", returned: 1 }]), `only bob's own message should stay, for bob: ${JSON.stringify(left)}`)
})
