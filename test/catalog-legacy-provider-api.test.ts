import { expect, test } from "vitest"

import { nowIso, sealJson } from "../src/daemon/crypto.ts"
import { createLlm, listProviders } from "../src/daemon/llm/index.ts"
import { modelsFor } from "../src/daemon/llm/presets.ts"
import type { Snapshot } from "../src/shared/model.ts"
import { client, status } from "./client.ts"
import { world } from "./helpers.ts"

const PRICE = { input: 1, output: 2 }

test("a legacy LLM provider without an API format is flagged as needing setup and cannot back a ready preset", async () => {
  const w = world()
  const admin = client(w.ctx, w.root)

  w.ctx.db.run(
    "INSERT INTO llm_providers (name, encrypted_config, updated) VALUES (?, ?, ?)",
    "legacy-gw",
    sealJson(w.ctx.key, { apiKey: "sk-legacy" }),
    nowIso(),
  )
  expect(listProviders(w.ctx).find((p) => p.name === "legacy-gw")?.api).toBeNull()

  const { id } = await admin.json<{ id: string }>("POST", "/api/admin/model-presets", { name: "Legacy", copyFrom: "default" })
  const preset = w.ctx.config.model_presets.find((p) => p.id === id)!
  preset.models = {
    agent: { provider: "legacy-gw", model: "m", usd_per_mtok: PRICE },
    subagent_fast: null,
    classifier_stage1: { provider: "legacy-gw", model: "m", usd_per_mtok: PRICE },
    classifier_stage2: { provider: "legacy-gw", model: "m", usd_per_mtok: PRICE },
    pi_detector: { provider: "legacy-gw", model: "m", usd_per_mtok: PRICE },
  }

  modelsFor(w.ctx, null).agent = preset.models.agent
  await expect(
    createLlm(w.ctx)({ role: "agent", workspaceId: null, system: "s", messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] }),
  ).rejects.toThrow(/no API format configured/)

  const snap = await admin.json<Snapshot>("GET", "/api/snapshot")
  const view = snap.modelPresets.find((p) => p.id === id)!
  expect(view.needsSetup).toBe(true)
  expect(await status(admin.json("PUT", "/api/admin/default-model-preset", { id }))).toBe(400)
  expect(await status(admin.json("PUT", `/api/workspaces/${w.teamWs}/model-preset`, { presetId: id }))).toBe(400)
  expect(await status(admin.json("PUT", "/api/admin/model-presets/default/models/pi_detector", { provider: "legacy-gw", model: "m", usdPerMtok: PRICE }))).toBe(
    400,
  )
})
