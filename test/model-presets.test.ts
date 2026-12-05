import { writeFileSync } from "node:fs"
import { expect, test } from "vitest"

import { configSchema, loadConfig, withLegacyModels } from "../src/daemon/config.ts"
import { setProvider } from "../src/daemon/llm/index.ts"
import { activeModels } from "../src/daemon/llm/presets.ts"
import type { Snapshot } from "../src/shared/model.ts"
import { client, status } from "./client.ts"
import { testContext, world } from "./helpers.ts"

const admin = async (w: ReturnType<typeof world>) => (await client(w.ctx, w.root).json<Snapshot>("GET", "/api/snapshot")).admin!

test("a config written with a single models block loads as one preset named Default that is in use", () => {
  const config = configSchema.parse(withLegacyModels({ models: { agent: { provider: "openrouter", model: "openai/gpt-5.4" } } }))
  expect(config.model_presets).toHaveLength(1)
  expect(config.model_presets[0]).toMatchObject({ id: "default", name: "Default", description: "" })
  expect(config.model_presets[0]!.models.agent).toEqual({ provider: "openrouter", model: "openai/gpt-5.4" })
  expect(config.model_presets[0]!.models.classifier_stage1.model).toBe("claude-haiku-5-5")
  expect(config.active_model_preset).toBe("default")
  expect("models" in config).toBe(false)
})

test("a config whose preset in use does not exist, or that repeats a preset name, is refused", () => {
  expect(() => configSchema.parse({ active_model_preset: "missing" })).toThrow("active_model_preset")
  expect(() =>
    configSchema.parse({
      model_presets: [
        { id: "a", name: "Fast" },
        { id: "b", name: "fast" },
      ],
      active_model_preset: "a",
    }),
  ).toThrow("its own name")
})

test("a System Admin saves the current models as a new preset, and only the preset in use drives requests", async () => {
  const w = world()
  const root = client(w.ctx, w.root)
  setProvider(w.ctx, "anthropic", { apiKey: "sk-ant" })
  setProvider(w.ctx, "openrouter", { api: "openai_chat", apiKey: "sk-or" })

  const { id } = await root.json<{ id: string }>("POST", "/api/admin/model-presets", { name: "  Economy ", description: "Cheaper models", copyFrom: "default" })
  let view = await admin(w)
  expect(view.modelPresets.map((p) => p.name)).toEqual(["Default", "Economy"])
  expect(view.modelPresets[1]).toMatchObject({ id, description: "Cheaper models", models: view.modelPresets[0]!.models })
  expect(view.activeModelPreset).toBe("default")

  await root.json("PUT", `/api/admin/model-presets/${id}/models/agent`, { provider: "openrouter", model: "openai/gpt-5.4", effort: "low" })
  expect(activeModels(w.ctx).agent.model).toBe("claude-opus-5-5")

  await root.json("PUT", "/api/admin/active-model-preset", { id })
  expect(activeModels(w.ctx).agent).toEqual({ provider: "openrouter", model: "openai/gpt-5.4", effort: "low" })
  view = await admin(w)
  expect(view.activeModelPreset).toBe(id)

  const saved = loadConfig(w.ctx.paths)
  expect(saved.active_model_preset).toBe(id)
  expect(saved.model_presets.find((p) => p.id === id)!.models.agent.model).toBe("openai/gpt-5.4")
})

test("preset names are unique regardless of case, and renaming keeps the models", async () => {
  const w = world()
  const root = client(w.ctx, w.root)
  const { id } = await root.json<{ id: string }>("POST", "/api/admin/model-presets", { name: "Economy", copyFrom: "default" })
  expect(await status(root.json("POST", "/api/admin/model-presets", { name: "economy", copyFrom: "default" }))).toBe(409)
  expect(await status(root.json("PUT", "/api/admin/model-presets/default", { name: "ECONOMY" }))).toBe(409)
  expect(await status(root.json("POST", "/api/admin/model-presets", { name: "   ", copyFrom: "default" }))).toBe(400)
  expect(await status(root.json("POST", "/api/admin/model-presets", { name: "Other", copyFrom: "missing" }))).toBe(400)

  await root.json("PUT", `/api/admin/model-presets/${id}`, { name: "Budget", description: "For experiments" })
  await root.json("PUT", `/api/admin/model-presets/${id}`, { name: "Budget" })
  const view = await admin(w)
  expect(view.modelPresets[1]).toMatchObject({ id, name: "Budget", description: "For experiments" })
  expect(view.modelPresets[1]!.models).toEqual(view.modelPresets[0]!.models)
})

test("a preset whose roles have no API key can't be put in use", async () => {
  const w = world()
  const root = client(w.ctx, w.root)
  const { id } = await root.json<{ id: string }>("POST", "/api/admin/model-presets", { name: "Economy", copyFrom: "default" })
  const res = await root("PUT", "/api/admin/active-model-preset", { id })
  expect(res.status).toBe(400)
  expect(((await res.json()) as { error: { message: string } }).error.message).toContain("Agent uses “anthropic”, which has no API key")
  expect(w.ctx.config.active_model_preset).toBe("default")
})

test("the preset in use can't be deleted, another one can, and providers used by any preset can't be removed", async () => {
  const w = world()
  const root = client(w.ctx, w.root)
  setProvider(w.ctx, "anthropic", { apiKey: "sk-ant" })
  setProvider(w.ctx, "openrouter", { api: "openai_chat", apiKey: "sk-or" })
  const { id } = await root.json<{ id: string }>("POST", "/api/admin/model-presets", { name: "Economy", copyFrom: "default" })
  await root.json("PUT", `/api/admin/model-presets/${id}/models/pi_detector`, { provider: "openrouter", model: "openai/gpt-5.4" })

  const blocked = await root("DELETE", "/api/admin/providers/openrouter")
  expect(blocked.status).toBe(409)
  expect(((await blocked.json()) as { error: { details: { blockers: string[] } } }).error.details.blockers).toEqual(["Prompt-injection check in “Economy”"])

  expect(await status(root.json("DELETE", "/api/admin/model-presets/default"))).toBe(409)
  await root.json("DELETE", `/api/admin/model-presets/${id}`)
  expect((await admin(w)).modelPresets.map((p) => p.id)).toEqual(["default"])
  expect(loadConfig(w.ctx.paths).model_presets.map((p) => p.id)).toEqual(["default"])
  await root.json("DELETE", "/api/admin/providers/openrouter")
})

test("only System Admins can manage model presets", async () => {
  const w = world()
  const member = client(w.ctx, w.alice)
  expect(await status(member.json("POST", "/api/admin/model-presets", { name: "Mine", copyFrom: "default" }))).toBe(403)
  expect(await status(member.json("PUT", "/api/admin/model-presets/default", { name: "Mine" }))).toBe(403)
  expect(await status(member.json("PUT", "/api/admin/active-model-preset", { id: "default" }))).toBe(403)
  expect(await status(member.json("DELETE", "/api/admin/model-presets/default"))).toBe(403)
  expect(w.ctx.config.model_presets).toHaveLength(1)
})

test("an existing hortusd.json with a models block keeps working after the upgrade", () => {
  const p = testContext().paths
  writeFileSync(p.config, JSON.stringify({ models: { agent: { provider: "anthropic", model: "claude-sonnet-5-5" } } }))
  const config = loadConfig(p)
  expect(config.model_presets[0]!.models.agent.model).toBe("claude-sonnet-5-5")
})
