import { ADMIN_PW, assert, run } from "./lib.mjs"

await run("rcp-foc", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  await A.goto(`${t.BASE}/settings/admin/providers`)
  await A.getByRole("button", { name: "Edit Agent model" }).click()
  const form = A.getByRole("dialog").first()

  await form.getByLabel("Cache read $/1M tokens (optional)").fill("0.2")
  const reset = form.getByRole("button", { name: "Use built-in prices" })
  await reset.focus()
  await A.keyboard.press("Enter")
  await reset.waitFor({ state: "hidden" })

  const active = await A.evaluate(() => ({
    tag: document.activeElement?.tagName,
    id: document.activeElement?.id,
    role: document.activeElement?.getAttribute("role"),
  }))
  assert(
    active.id === "mr-in-usd",
    `activating "Use built-in prices" with the keyboard should move focus to the Input price field (#mr-in-usd), not drop it to ${JSON.stringify(active)}`,
  )
})
