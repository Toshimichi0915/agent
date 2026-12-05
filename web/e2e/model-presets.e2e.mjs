import { ADMIN_PW, assert, run } from "./lib.mjs"

run("model-presets", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const snapshot = async () => (await t.api(A, "GET", "/api/snapshot")).body.admin
  const form = A.getByRole("dialog").first()
  const toast = (text) => A.locator("li[data-swipe-direction]", { hasText: text }).first().waitFor()
  const rowMenu = async (name, item) => {
    await A.getByRole("button", { name: `Actions for preset ${name}`, exact: true }).click()
    await A.getByRole("menuitem", { name: item }).click()
  }
  const confirm = async (title, button) => {
    const d = A.getByRole("alertdialog")
    await d.getByText(title).waitFor()
    await d.getByRole("button", { name: button, exact: true }).click()
    await d.waitFor({ state: "hidden" })
  }

  await A.goto(`${t.BASE}/settings/admin/providers`)
  await A.getByRole("heading", { name: "Model presets" }).waitFor()
  const defaultToggle = A.getByRole("button", { name: /^Default/, expanded: true })
  await defaultToggle.waitFor()
  await A.getByRole("button", { name: "Edit Agent model in Default", exact: true }).waitFor()

  // A preset whose provider has no API key can't be put in use
  await t.api(A, "POST", "/api/admin/model-presets", { name: "Spare", copyFrom: "default" })
  await A.getByRole("button", { name: /^Spare.*4 roles need setup/ }).waitFor()
  await A.getByRole("button", { name: "Actions for preset Spare", exact: true }).click()
  await A.getByRole("menuitem", { name: /Use this preset/ })
    .getByText("Fix the roles that need setup first")
    .waitFor()
  await A.keyboard.press("Escape")
  await t.api(A, "POST", "/api/admin/providers", { name: "anthropic", api: "anthropic", apiKey: "sk-ant-e2e" })
  await A.getByText("Model provider API key missing").waitFor({ state: "detached" })

  // Save the current models as a new preset
  await A.getByRole("button", { name: "New preset" }).click()
  await form.getByLabel("Name", { exact: true }).fill("default")
  await form.getByText("A preset named “default” already exists.").waitFor()
  assert(await form.getByRole("button", { name: "Create preset", exact: true }).isDisabled(), "a duplicate preset name must not be submittable")
  await form.getByLabel("Name", { exact: true }).fill("Economy")
  await form.getByLabel("Description (optional)").fill("Cheaper models for experiments")
  assert((await form.getByLabel("Copy models from").inputValue()) === "default", "a new preset should start from the preset in use")
  await form.getByRole("button", { name: "Create preset", exact: true }).click()
  await toast("Preset “Economy” created")
  await form.waitFor({ state: "hidden" })
  await A.getByRole("button", { name: /^Economy/, expanded: true }).waitFor()
  await A.getByText("Cheaper models for experiments").waitFor()

  // Change a role in the new preset only
  await A.getByRole("button", { name: "Edit Agent model in Economy", exact: true }).click()
  await form.getByText("Configure Agent in “Economy”").waitFor()
  await form.getByLabel("Common models").selectOption("claude-sonnet-5-5")
  await form.getByRole("button", { name: "Save model", exact: true }).click()
  await toast("Agent model updated in “Economy”")
  await form.waitFor({ state: "hidden" })
  let admin = await snapshot()
  const economy = admin.modelPresets.find((p) => p.name === "Economy")
  assert(economy.models.agent.model === "claude-sonnet-5-5", "the Economy agent model was not saved")
  assert(admin.modelPresets.find((p) => p.id === "default").models.agent.model === "claude-opus-5-5", "editing Economy must not change Default")

  // The preset in use can't be deleted
  await A.getByRole("button", { name: "Actions for preset Default", exact: true }).click()
  await A.getByRole("menuitem", { name: /Delete/ })
    .getByText("Use another preset first")
    .waitFor()
  await A.keyboard.press("Escape")

  // Switch to the new preset
  await rowMenu("Economy", "Use this preset")
  await confirm("Use “Economy”?", "Use preset")
  await toast("Now using “Economy”")
  admin = await snapshot()
  assert(admin.activeModelPreset === economy.id, "Economy should be in use")
  await A.getByRole("button", { name: /^Economy.*In use/ }).waitFor()

  // Duplicate and rename
  await rowMenu("Economy", "Duplicate")
  assert((await form.getByLabel("Name", { exact: true }).inputValue()) === "Economy (copy)", "a duplicate should get a free name")
  assert((await form.getByLabel("Copy models from").count()) === 0, "a duplicate copies the preset it was made from, so it shouldn't ask again")
  await form.getByRole("button", { name: "Create preset", exact: true }).click()
  await toast("Preset “Economy (copy)” created")
  await form.waitFor({ state: "hidden" })
  await rowMenu("Economy (copy)", "Rename")
  await form.getByLabel("Name", { exact: true }).fill("Budget")
  await form.getByRole("button", { name: "Save changes", exact: true }).click()
  await toast("Preset “Budget” saved")
  await form.waitFor({ state: "hidden" })
  admin = await snapshot()
  assert(admin.modelPresets.find((p) => p.name === "Budget")?.models.agent.model === "claude-sonnet-5-5", "a duplicate should copy the models")

  // Delete a preset that isn't in use; focus stays on the page
  await rowMenu("Budget", "Delete")
  await confirm("Delete preset “Budget”?", "Delete preset")
  await toast("Preset “Budget” deleted")
  assert(!(await snapshot()).modelPresets.some((p) => p.name === "Budget"), "Budget was not deleted")
  assert((await A.evaluate(() => document.activeElement?.tagName)) !== "BODY", "focus should stay in the page after deleting a preset")

  const mobile = await t.page("dark", { width: 380, height: 800 })
  await t.login(mobile, "admin", ADMIN_PW)
  await mobile.goto(`${t.BASE}/settings/admin/providers`)
  await mobile.getByRole("button", { name: "Edit Agent model in Economy", exact: true }).waitFor()
  const overflow = await mobile.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
  assert(!overflow, "AI & models page overflows horizontally at 380px with presets")
})
