import { ADMIN_PW, assert, run } from "./lib.mjs"

await run(
  "rcp-val",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    await A.goto(`${t.BASE}/settings/admin/providers`)
    await A.getByRole("button", { name: "Edit Agent model" }).click()
    const form = A.getByRole("dialog").first()

    await form.getByLabel(/Input \$\/1M tokens/).fill("4")
    await form.getByLabel(/Output \$\/1M tokens/).fill("20")
    const cacheReadField = form.getByLabel("Cache read $/1M tokens (optional)")
    await cacheReadField.fill("-1")
    await form.getByRole("button", { name: "Save model", exact: true }).click()

    assert(
      (await cacheReadField.getAttribute("aria-invalid")) === "true",
      "negative Cache read price should trigger inline aria-invalid and role=alert validation instead of native HTML5 constraint popup",
    )
    await form.getByRole("alert").filter({ hasText: "Enter a number from 0 to 10,000." }).waitFor({ timeout: 2000 })
  },
  { config: { model_presets: [{ id: "default", name: "Default", models: { agent: { provider: "demo", model: "demo-model" } } }] } },
)
