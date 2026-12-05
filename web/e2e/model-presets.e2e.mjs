import { ADMIN_PW, assert, run } from "./lib.mjs"

run("model-presets", async (t) => {
  const A = await t.page()
  await t.login(A, "admin", ADMIN_PW)
  const snapshot = async () => (await t.api(A, "GET", "/api/snapshot")).body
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
  await A.getByRole("button", { name: /^Default.*Default/, expanded: true }).waitFor()
  await A.getByRole("button", { name: "Edit Agent model in Default", exact: true }).waitFor()

  // A preset with unconfigured roles can't be made the default
  await t.api(A, "POST", "/api/admin/model-presets", { name: "Spare", copyFrom: "default" })
  await A.getByRole("button", { name: /^Spare.*4 roles need setup/ }).waitFor()
  await A.getByRole("button", { name: "Actions for preset Spare", exact: true }).click()
  await A.getByRole("menuitem", { name: /Make default/ })
    .getByText("Fix the roles that need setup first")
    .waitFor()
  await A.keyboard.press("Escape")

  await t.api(A, "POST", "/api/admin/providers", { name: "openai", api: "openai_responses", apiKey: "sk-oai-e2e", baseUrl: "http://127.0.0.1:1" })
  for (const [role, model, price] of [
    ["agent", "gpt-5.4", { input: 2.5, output: 10 }],
    ["classifier_stage1", "gpt-5-nano", { input: 0.05, output: 0.4 }],
    ["classifier_stage2", "gpt-5.4", { input: 2.5, output: 10 }],
    ["pi_detector", "gpt-5-nano", { input: 0.05, output: 0.4 }],
  ]) {
    await t.api(A, "PUT", `/api/admin/model-presets/default/models/${role}`, { provider: "openai", model, usdPerMtok: price })
  }
  await A.getByText("Models need setup").waitFor({ state: "detached" })

  // Save the current models as a new preset, kept for System Admins
  await A.getByRole("button", { name: "New preset" }).click()
  await form.getByLabel("Name", { exact: true }).fill("default")
  await form.getByText("A preset named “default” already exists.").waitFor()
  assert(await form.getByRole("button", { name: "Create preset", exact: true }).isDisabled(), "a duplicate preset name must not be submittable")
  await form.getByLabel("Name", { exact: true }).fill("Economy")
  await form.getByLabel("Description (optional)").fill("Cheaper models for experiments")
  assert((await form.getByLabel("Copy models from").inputValue()) === "default", "a new preset should start from the default preset")
  await form.getByRole("switch", { name: "Workspace Admins can choose this preset" }).click()
  await form.getByRole("button", { name: "Create preset", exact: true }).click()
  await toast("Preset “Economy” created")
  await form.waitFor({ state: "hidden" })
  await A.getByRole("button", { name: /^Economy.*Only System Admins can choose/, expanded: true }).waitFor()
  await A.getByText("Cheaper models for experiments").waitFor()

  // Change a role in the new preset only
  await A.getByRole("button", { name: "Edit Agent model in Economy", exact: true }).click()
  await form.getByText("Configure Agent in “Economy”").waitFor()
  await form.getByLabel("Model ID").fill("gpt-5-mini")
  await form.getByLabel("Input $/1M tokens").fill("0.25")
  await form.getByLabel("Output $/1M tokens").fill("2")
  await form.getByRole("button", { name: "Save model", exact: true }).click()
  await toast("Agent model updated in “Economy”")
  await form.waitFor({ state: "hidden" })
  let db = await snapshot()
  const economy = db.modelPresets.find((p) => p.name === "Economy")
  assert(economy.models.agent.model === "gpt-5-mini" && economy.systemAdminsOnly, "the Economy preset was not saved as set")
  assert(db.modelPresets.find((p) => p.id === "default").models.agent.model === "gpt-5.4", "editing Economy must not change Default")

  // The default preset can't be deleted
  await A.getByRole("button", { name: "Actions for preset Default", exact: true }).click()
  await A.getByRole("menuitem", { name: /Delete/ })
    .getByText("Make another preset the default first")
    .waitFor()
  await A.keyboard.press("Escape")

  // A new workspace can start with a preset
  await A.goto(`${t.BASE}/settings/admin/workspaces`)
  await A.getByRole("button", { name: "New workspace" }).click()
  await form.getByLabel("Name", { exact: true }).fill("presets-ws")
  await form.getByText("A single user").click()
  await form.getByLabel("User", { exact: true }).selectOption({ label: "admin" })
  await form.getByLabel("AI models").selectOption({ label: "Economy" })
  await form.getByRole("button", { name: "Create workspace", exact: true }).click()
  await toast("Workspace “presets-ws” created")
  await A.getByText("Models: Economy").first().waitFor()
  db = await snapshot()
  const ws = db.workspaces.find((w) => w.name === "presets-ws")
  assert(ws.modelPresetId === economy.id, "the new workspace should use Economy")

  // The new-session composer shows the workspace's models
  await A.goto(`${t.BASE}/w/${ws.id}/new`)
  await A.getByRole("button", { name: "AI models: Economy preset, agent gpt-5-mini" }).click()
  await A.getByRole("dialog", { name: "Economy" }).getByText("Model preset chosen for this workspace").waitFor()
  await A.keyboard.press("Escape")

  // The workspace switches back to the default from its settings
  await A.goto(`${t.BASE}/settings/workspace/${ws.id}/models`)
  await A.getByRole("heading", { name: "AI models", level: 1 }).waitFor()
  assert(await A.getByRole("radio", { name: /^Economy/ }).isChecked(), "Economy should be selected")
  await A.getByRole("radio", { name: /^Use the default/ }).click()
  await toast("This workspace now uses the default (“Default”)")
  assert((await snapshot()).workspaces.find((w) => w.id === ws.id).modelPresetId === null, "the workspace should follow the default")
  await A.getByText("From the “Default” preset, the default.").waitFor()
  await A.getByRole("radio", { name: /^Economy/ }).click()
  await toast("This workspace now uses “Economy”")

  // Make Economy the default
  await A.goto(`${t.BASE}/settings/admin/providers`)
  await A.getByRole("button", { name: /^Economy.*Used by presets-ws/ }).waitFor()
  await rowMenu("Economy", "Make default")
  await confirm("Make “Economy” the default preset?", "Make default")
  await toast("“Economy” is now the default preset")
  assert((await snapshot()).defaultModelPreset === economy.id, "Economy should be the default")
  await A.getByRole("button", { name: /^Economy.*Default/ }).waitFor()

  // Duplicate and edit
  await rowMenu("Economy", "Duplicate")
  assert((await form.getByLabel("Name", { exact: true }).inputValue()) === "Economy (copy)", "a duplicate should get a free name")
  assert((await form.getByLabel("Copy models from").count()) === 0, "a duplicate copies the preset it was made from, so it shouldn't ask again")
  await form.getByRole("button", { name: "Create preset", exact: true }).click()
  await toast("Preset “Economy (copy)” created")
  await form.waitFor({ state: "hidden" })
  await rowMenu("Economy (copy)", "Edit details")
  await form.getByLabel("Name", { exact: true }).fill("Budget")
  await form.getByRole("button", { name: "Save changes", exact: true }).click()
  await toast("Preset “Budget” saved")
  await form.waitFor({ state: "hidden" })
  db = await snapshot()
  assert(db.modelPresets.find((p) => p.name === "Budget")?.models.agent.model === "gpt-5-mini", "a duplicate should copy the models")

  // Delete a preset a workspace uses; the workspace falls back to the default; focus stays on the page
  const pin = await t.api(A, "PUT", `/api/workspaces/${ws.id}/model-preset`, { presetId: db.modelPresets.find((p) => p.name === "Budget").id })
  assert(pin.status === 200, `pinning Budget failed: ${JSON.stringify(pin)}`)
  await A.getByRole("button", { name: /^Budget.*Used by presets-ws/ }).waitFor()
  await rowMenu("Budget", "Delete")
  const d = A.getByRole("alertdialog")
  await d.getByText("presets-ws").waitFor()
  await confirm("Delete preset “Budget”?", "Delete preset")
  await toast("Preset “Budget” deleted")
  db = await snapshot()
  assert(!db.modelPresets.some((p) => p.name === "Budget"), "Budget was not deleted")
  assert(db.workspaces.find((w) => w.id === ws.id).modelPresetId === null, "the workspace should fall back to the default")
  assert((await A.evaluate(() => document.activeElement?.tagName)) !== "BODY", "focus should stay in the page after deleting a preset")

  const mobile = await t.page("dark", { width: 380, height: 800 })
  await t.login(mobile, "admin", ADMIN_PW)
  for (const path of ["/settings/admin/providers", `/settings/workspace/${ws.id}/models`, `/w/${ws.id}/new`]) {
    await mobile.goto(`${t.BASE}${path}`)
    await mobile.getByRole("main").waitFor()
    await mobile.waitForTimeout(300)
    const overflow = await mobile.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
    assert(!overflow, `${path} overflows horizontally at 380px`)
  }
})
