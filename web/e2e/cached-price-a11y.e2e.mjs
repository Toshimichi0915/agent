import { ADMIN_PW, assert, run } from "./lib.mjs"

await run(
  "rcp-a11y",
  async (t) => {
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    await A.goto(`${t.BASE}/settings/admin/providers`)
    await A.getByRole("button", { name: "Edit Agent model" }).click()
    const form = A.getByRole("dialog").first()

    const inputField = form.getByLabel(/Input \$\/1M tokens/)
    const hintId = await inputField.getAttribute("aria-describedby")
    assert(!!hintId, "Input price field should initially reference the shared price hint")

    await form.getByLabel("Cache read $/1M tokens (optional)").fill("0.2")
    await form.getByRole("button", { name: "Save model", exact: true }).click()
    assert((await inputField.getAttribute("aria-invalid")) === "true", "Input price should be marked aria-invalid")
    const describedAfterError = (await inputField.getAttribute("aria-describedby")) ?? ""
    const ids = describedAfterError.split(/\s+/).filter(Boolean)
    assert(
      ids.includes(hintId) && ids.length >= 2,
      `aria-describedby should keep both the shared price hint (${hintId}) and the field error, got ${JSON.stringify(describedAfterError)}`,
    )
  },
  { config: { model_presets: [{ id: "default", name: "Default", models: { agent: { provider: "demo", model: "demo-model" } } }] } },
)
