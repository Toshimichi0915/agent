import { writeFileSync } from "node:fs"
import { expect, test } from "vitest"

import { configSchema, loadConfig, withLegacyModels } from "../src/daemon/config.ts"
import { setProvider } from "../src/daemon/llm/index.ts"
import { modelsFor } from "../src/daemon/llm/presets.ts"
import type { Snapshot } from "../src/shared/model.ts"
import { client, status } from "./client.ts"
import { engineWorld, say } from "./engine-helpers.ts"
import { testContext, world } from "./helpers.ts"

const snapshot = async (w: ReturnType<typeof world>, as = w.root) => client(w.ctx, as).json<Snapshot>("GET", "/api/snapshot")
const errorOf = async (res: Response) => ((await res.json()) as { error: { message: string } }).error.message

function keyed(w: ReturnType<typeof world>) {
  setProvider(w.ctx, "anthropic", { apiKey: "sk-ant" })
  setProvider(w.ctx, "openrouter", { api: "openai_chat", apiKey: "sk-or" })
}

test("a config written with a single models block loads as one preset named Default that is the default", () => {
  const config = configSchema.parse(withLegacyModels({ models: { agent: { provider: "openrouter", model: "openai/gpt-5.4" } } }))
  expect(config.model_presets).toHaveLength(1)
  expect(config.model_presets[0]).toMatchObject({ id: "default", name: "Default", description: "", system_admins_only: false })
  expect(config.model_presets[0]!.models.agent).toEqual({ provider: "openrouter", model: "openai/gpt-5.4" })
  expect(config.model_presets[0]!.models.classifier_stage1.model).toBe("claude-haiku-5-5")
  expect(config.default_model_preset).toBe("default")
  expect("models" in config).toBe(false)
})

test("a config whose default preset does not exist, or that repeats a preset name, is refused", () => {
  expect(() => configSchema.parse({ default_model_preset: "missing" })).toThrow("default_model_preset")
  expect(() =>
    configSchema.parse({
      model_presets: [
        { id: "a", name: "Fast" },
        { id: "b", name: "fast" },
      ],
      default_model_preset: "a",
    }),
  ).toThrow("its own name")
})

test("an existing hortusd.json with a models block keeps working after the upgrade", () => {
  const p = testContext().paths
  writeFileSync(p.config, JSON.stringify({ models: { agent: { provider: "anthropic", model: "claude-sonnet-5-5" } } }))
  expect(loadConfig(p).model_presets[0]!.models.agent.model).toBe("claude-sonnet-5-5")
})

test("a System Admin saves the current models as a new preset and makes it the default", async () => {
  const w = world()
  const root = client(w.ctx, w.root)
  keyed(w)

  const { id } = await root.json<{ id: string }>("POST", "/api/admin/model-presets", { name: "  Economy ", description: "Cheaper models", copyFrom: "default" })
  let view = await snapshot(w)
  expect(view.modelPresets.map((p) => p.name)).toEqual(["Default", "Economy"])
  expect(view.modelPresets[1]).toMatchObject({ id, description: "Cheaper models", systemAdminsOnly: false, models: view.modelPresets[0]!.models })
  expect(view.defaultModelPreset).toBe("default")

  await root.json("PUT", `/api/admin/model-presets/${id}/models/agent`, { provider: "openrouter", model: "openai/gpt-5.4", effort: "low" })
  expect(modelsFor(w.ctx, w.teamWs).agent.model).toBe("claude-opus-5-5")

  await root.json("PUT", "/api/admin/default-model-preset", { id })
  expect(modelsFor(w.ctx, w.teamWs).agent).toEqual({ provider: "openrouter", model: "openai/gpt-5.4", effort: "low" })
  view = await snapshot(w)
  expect(view.defaultModelPreset).toBe(id)
  expect(loadConfig(w.ctx.paths).default_model_preset).toBe(id)
})

test("preset names are unique regardless of case, and a rename keeps the models and the description left out", async () => {
  const w = world()
  const root = client(w.ctx, w.root)
  const { id } = await root.json<{ id: string }>("POST", "/api/admin/model-presets", { name: "Economy", copyFrom: "default" })
  expect(await status(root.json("POST", "/api/admin/model-presets", { name: "economy", copyFrom: "default" }))).toBe(409)
  expect(await status(root.json("PUT", "/api/admin/model-presets/default", { name: "ECONOMY" }))).toBe(409)
  expect(await status(root.json("POST", "/api/admin/model-presets", { name: "   ", copyFrom: "default" }))).toBe(400)
  expect(await status(root.json("POST", "/api/admin/model-presets", { name: "Other", copyFrom: "missing" }))).toBe(400)

  await root.json("PUT", `/api/admin/model-presets/${id}`, { name: "Budget", description: "For experiments", systemAdminsOnly: true })
  await root.json("PUT", `/api/admin/model-presets/${id}`, { name: "Budget" })
  const view = await snapshot(w)
  expect(view.modelPresets[1]).toMatchObject({ id, name: "Budget", description: "For experiments", systemAdminsOnly: true })
  expect(view.modelPresets[1]!.models).toEqual(view.modelPresets[0]!.models)
})

test("a preset whose roles have no API key can't be made the default or chosen for a workspace", async () => {
  const w = world()
  const root = client(w.ctx, w.root)
  const { id } = await root.json<{ id: string }>("POST", "/api/admin/model-presets", { name: "Economy", copyFrom: "default" })
  const res = await root("PUT", "/api/admin/default-model-preset", { id })
  expect(res.status).toBe(400)
  expect(await errorOf(res)).toContain("Agent uses “anthropic”, which has no API key")
  expect(w.ctx.config.default_model_preset).toBe("default")
  expect(await status(root.json("PUT", `/api/workspaces/${w.teamWs}/model-preset`, { presetId: id }))).toBe(400)
  expect((await snapshot(w, w.alice)).modelPresets.map((p) => p.needsSetup)).toEqual([true, true])
  keyed(w)
  expect((await snapshot(w, w.alice)).modelPresets.map((p) => p.needsSetup)).toEqual([false, false])
})

test("a config written with the earlier active_model_preset key keeps its default preset", () => {
  const config = configSchema.parse(
    withLegacyModels({
      model_presets: [
        { id: "default", name: "Default" },
        { id: "eco", name: "Economy" },
      ],
      active_model_preset: "eco",
    }),
  )
  expect(config.default_model_preset).toBe("eco")
})

test("a Workspace Admin picks a preset for the workspace; members only see it", async () => {
  const w = world()
  keyed(w)
  const root = client(w.ctx, w.root)
  const { id } = await root.json<{ id: string }>("POST", "/api/admin/model-presets", { name: "Economy", copyFrom: "default" })
  await root.json("PUT", `/api/admin/model-presets/${id}/models/agent`, { provider: "anthropic", model: "claude-sonnet-5-5" })

  expect(await status(client(w.ctx, w.bob).json("PUT", `/api/workspaces/${w.teamWs}/model-preset`, { presetId: id }))).toBe(403)
  expect(await status(client(w.ctx, w.carol).json("PUT", `/api/workspaces/${w.teamWs}/model-preset`, { presetId: id }))).toBe(404)
  await client(w.ctx, w.alice).json("PUT", `/api/workspaces/${w.teamWs}/model-preset`, { presetId: id })

  expect(modelsFor(w.ctx, w.teamWs).agent.model).toBe("claude-sonnet-5-5")
  expect(modelsFor(w.ctx, w.aliceWs).agent.model).toBe("claude-opus-5-5")
  expect(modelsFor(w.ctx, null).agent.model).toBe("claude-opus-5-5")
  const bobView = await snapshot(w, w.bob)
  expect(bobView.workspaces.find((x) => x.id === w.teamWs)!.modelPresetId).toBe(id)
  expect(bobView.modelPresets.map((p) => p.name)).toEqual(["Default", "Economy"])
  expect(bobView.admin).toBeNull()

  await client(w.ctx, w.alice).json("PUT", `/api/workspaces/${w.teamWs}/model-preset`, { presetId: null })
  expect(modelsFor(w.ctx, w.teamWs).agent.model).toBe("claude-opus-5-5")
  expect(await status(client(w.ctx, w.alice).json("PUT", `/api/workspaces/${w.teamWs}/model-preset`, { presetId: "missing" }))).toBe(400)
})

test("only a System Admin can choose a preset kept for System Admins, and a workspace already on it can keep it", async () => {
  const w = world()
  keyed(w)
  const root = client(w.ctx, w.root)
  const alice = client(w.ctx, w.alice)
  const { id } = await root.json<{ id: string }>("POST", "/api/admin/model-presets", { name: "Premium", copyFrom: "default", systemAdminsOnly: true })

  const res = await alice("PUT", `/api/workspaces/${w.teamWs}/model-preset`, { presetId: id })
  expect(res.status).toBe(403)
  expect(await errorOf(res)).toContain("Only a System Admin can choose “Premium”")

  await root.json("PUT", `/api/workspaces/${w.teamWs}/model-preset`, { presetId: id })
  await alice.json("PUT", `/api/workspaces/${w.teamWs}/model-preset`, { presetId: id })
  await alice.json("PUT", `/api/workspaces/${w.teamWs}/model-preset`, { presetId: null })
  expect(await status(alice.json("PUT", `/api/workspaces/${w.teamWs}/model-preset`, { presetId: id }))).toBe(403)

  const created = await root.json<{ id: string }>("POST", "/api/workspaces", { name: "premium-ws", ownerKind: "group", ownerId: w.team, modelPresetId: id })
  expect((await snapshot(w)).workspaces.find((x) => x.id === created.id)!.modelPresetId).toBe(id)
  expect(await status(alice.json("POST", "/api/workspaces", { name: "mine", ownerKind: "user", ownerId: w.alice.id, modelPresetId: id }))).toBe(403)
})

test("deleting a preset moves its workspaces back to the default; the default preset and providers in use can't be deleted", async () => {
  const w = world()
  keyed(w)
  const root = client(w.ctx, w.root)
  const { id } = await root.json<{ id: string }>("POST", "/api/admin/model-presets", { name: "Economy", copyFrom: "default" })
  await root.json("PUT", `/api/admin/model-presets/${id}/models/pi_detector`, { provider: "openrouter", model: "openai/gpt-5.4" })
  await root.json("PUT", `/api/workspaces/${w.teamWs}/model-preset`, { presetId: id })

  const blocked = await root("DELETE", "/api/admin/providers/openrouter")
  expect(blocked.status).toBe(409)
  expect(((await blocked.json()) as { error: { details: { blockers: string[] } } }).error.details.blockers).toEqual(["Prompt-injection check in “Economy”"])

  expect(await status(root.json("DELETE", "/api/admin/model-presets/default"))).toBe(409)
  await root.json("DELETE", `/api/admin/model-presets/${id}`)
  const view = await snapshot(w)
  expect(view.modelPresets.map((p) => p.id)).toEqual(["default"])
  expect(view.workspaces.find((x) => x.id === w.teamWs)!.modelPresetId).toBeNull()
  expect(loadConfig(w.ctx.paths).model_presets.map((p) => p.id)).toEqual(["default"])
  await root.json("DELETE", "/api/admin/providers/openrouter")
})

test("only System Admins can manage model presets", async () => {
  const w = world()
  const member = client(w.ctx, w.alice)
  expect(await status(member.json("POST", "/api/admin/model-presets", { name: "Mine", copyFrom: "default" }))).toBe(403)
  expect(await status(member.json("PUT", "/api/admin/model-presets/default", { name: "Mine" }))).toBe(403)
  expect(await status(member.json("PUT", "/api/admin/default-model-preset", { id: "default" }))).toBe(403)
  expect(await status(member.json("DELETE", "/api/admin/model-presets/default"))).toBe(403)
  expect(w.ctx.config.model_presets).toHaveLength(1)
})

test("a session's model calls name its workspace, so they use the workspace's preset", async () => {
  const w = engineWorld([say("Hello.")])
  await w.start({ text: "hi" })
  expect(w.llm.calls[0]!.workspaceId).toBe(w.teamWs)
  expect(w.llm.safety.every((call) => call.workspaceId === w.teamWs)).toBe(true)
  w.stop()
})
