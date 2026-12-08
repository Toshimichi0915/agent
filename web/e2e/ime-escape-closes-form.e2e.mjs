import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("r12-imeform", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const me = (await t.api(A, "GET", "/api/snapshot")).body.me
  const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
  await A.goto(`${t.BASE}/w/${wid}/schedules`)
  await A.getByRole("button", { name: "New schedule" }).click()
  const dialog = A.getByRole("dialog")
  await dialog.getByLabel("Name").fill("週次レポート")
  const prompt = dialog.getByLabel("What each run should do")
  await prompt.fill("依存関係を確認して、reports/deps.md に要約を書いてください。古いものは")
  await prompt.evaluate((el) =>
    el.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 229, isComposing: true, bubbles: true, cancelable: true })),
  )
  await A.waitForTimeout(500)
  const open = await dialog.isVisible()
  let kept = ""
  if (!open) {
    await A.getByRole("button", { name: "New schedule" }).click()
    kept = await dialog.getByLabel("What each run should do").inputValue()
  }
  assert(
    open,
    `pressing Escape to cancel an IME conversion (Japanese/Chinese/Korean input) while writing a schedule prompt closes the "New schedule" dialog and throws the whole form away (reopened, the prompt is ${JSON.stringify(kept)})`,
  )
})
