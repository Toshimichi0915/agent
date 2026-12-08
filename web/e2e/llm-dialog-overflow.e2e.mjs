import { ADMIN_PW, assert, run } from "./lib.mjs"

run("llm-dialog-overflow", async (t) => {
  const page = await t.page("light", { width: 380, height: 800 })
  await t.login(page, "admin", ADMIN_PW)
  const longName = "a".repeat(64)
  await t.api(page, "POST", "/api/admin/providers", { name: longName, api: "openai_chat", apiKey: "sk-long" })

  await page.goto(`${t.BASE}/settings/admin/providers`)
  await page.getByRole("heading", { name: "AI & models", exact: true, level: 1 }).waitFor()
  await page.getByRole("button", { name: `Actions for ${longName}` }).click()
  await page.getByRole("menuitem", { name: "Edit" }).click()

  const dlg = page.getByRole("dialog").first()
  await dlg.getByText("Edit provider").waitFor()
  const metrics = await page.evaluate(() => {
    const dialog = document.querySelector("[role=dialog]")
    return { scrollWidth: dialog.scrollWidth, clientWidth: dialog.clientWidth }
  })
  assert(
    metrics.scrollWidth <= metrics.clientWidth + 1,
    `Edit provider dialog overflows horizontally at 380px: scrollWidth=${metrics.scrollWidth} > clientWidth=${metrics.clientWidth}`,
  )
})
