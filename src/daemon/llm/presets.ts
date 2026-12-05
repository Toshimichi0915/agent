import type { z } from "zod"

import type { createModelPresetBody, modelPresetBody, modelRoleBody } from "../../shared/api.ts"
import { isValidLlmProviderName, knownModelPrice, LLM_ROLE_LABELS, LLM_ROLES, modelSetupProblem, type LlmRole } from "../../shared/llm.ts"
import type { ModelPreset, ModelSettings } from "../../shared/model.ts"
import { roleInPreset } from "../../shared/wording.ts"
import { saveConfig, type Config } from "../config.ts"
import type { Ctx } from "../context.ts"
import { requireSysAdmin } from "../core/acl.ts"
import { newId } from "../crypto.ts"
import type { UserRow } from "../db/rows.ts"
import { conflict, invalid, notFound } from "../errors.ts"
import type { ModelConfig } from "./types.ts"

type StoredPreset = Config["model_presets"][number]

export const activeModels = (ctx: Ctx) => ctx.config.model_presets.find((preset) => preset.id === ctx.config.active_model_preset)!.models

export const providerUses = (ctx: Ctx, provider: string): string[] =>
  ctx.config.model_presets.flatMap((preset) =>
    LLM_ROLES.filter((role) => preset.models[role].provider === provider).map((role) => roleInPreset(role, preset.name)),
  )

function settingsView(m: ModelConfig): ModelSettings {
  return {
    provider: m.provider,
    model: m.model,
    effort: m.effort ?? null,
    reasoning: m.reasoning ?? null,
    maxTokens: m.max_tokens ?? null,
    contextTokens: m.context_tokens ?? null,
    usdPerMtok: m.usd_per_mtok ? { input: m.usd_per_mtok.input, output: m.usd_per_mtok.output } : null,
  }
}

export function presetsView(ctx: Ctx): { modelPresets: ModelPreset[]; activeModelPreset: string } {
  return {
    modelPresets: ctx.config.model_presets.map((preset) => ({
      id: preset.id,
      name: preset.name,
      description: preset.description,
      models: Object.fromEntries(LLM_ROLES.map((role) => [role, settingsView(preset.models[role])])) as Record<LlmRole, ModelSettings>,
    })),
    activeModelPreset: ctx.config.active_model_preset,
  }
}

function findPreset(ctx: Ctx, id: string): StoredPreset {
  const preset = ctx.config.model_presets.find((p) => p.id === id)
  if (!preset) throw notFound("Model preset")
  return preset
}

function checkName(ctx: Ctx, name: string, exceptId: string | null): void {
  if (ctx.config.model_presets.some((p) => p.id !== exceptId && p.name.toLowerCase() === name.toLowerCase())) {
    throw conflict(`A model preset named “${name}” already exists. Choose another name.`)
  }
}

function savePresets(ctx: Ctx, next: Pick<Config, "model_presets" | "active_model_preset">): void {
  saveConfig(ctx.paths, { ...ctx.config, ...next })
  ctx.config.model_presets = next.model_presets
  ctx.config.active_model_preset = next.active_model_preset
}

export function createModelPreset(ctx: Ctx, actor: UserRow, input: z.output<typeof createModelPresetBody>): string {
  let id = ""
  ctx.db.tx(() => {
    requireSysAdmin(ctx, actor)
    const source = ctx.config.model_presets.find((p) => p.id === input.copyFrom)
    if (!source) throw invalid("The preset to copy models from no longer exists. Reload the page and choose another one.")
    checkName(ctx, input.name, null)
    id = newId("mp")
    const preset: StoredPreset = { id, name: input.name, description: input.description ?? "", models: structuredClone(source.models) }
    savePresets(ctx, { model_presets: [...ctx.config.model_presets, preset], active_model_preset: ctx.config.active_model_preset })
  })
  return id
}

export function updateModelPreset(ctx: Ctx, actor: UserRow, id: string, input: z.output<typeof modelPresetBody>): void {
  ctx.db.tx(() => {
    requireSysAdmin(ctx, actor)
    findPreset(ctx, id)
    checkName(ctx, input.name, id)
    savePresets(ctx, {
      model_presets: ctx.config.model_presets.map((p) => (p.id === id ? { ...p, name: input.name, description: input.description ?? p.description } : p)),
      active_model_preset: ctx.config.active_model_preset,
    })
  })
}

export function setActiveModelPreset(ctx: Ctx, actor: UserRow, id: string): void {
  ctx.db.tx(() => {
    requireSysAdmin(ctx, actor)
    const preset = findPreset(ctx, id)
    const keyed = new Set(ctx.db.all<{ name: string }>("SELECT name FROM llm_providers").map((row) => row.name))
    const problems = LLM_ROLES.flatMap((role) => {
      const m = preset.models[role]
      const problem = modelSetupProblem({ provider: m.provider, model: m.model, hasCustomPrice: !!m.usd_per_mtok }, keyed)
      if (problem === "no API key") return [`${LLM_ROLE_LABELS[role]} uses “${m.provider}”, which has no API key`]
      if (problem === "no price") return [`${LLM_ROLE_LABELS[role]} has no price for “${m.model}”`]
      return []
    })
    if (problems.length) {
      throw invalid(`“${preset.name}” can't be used yet: ${problems.join("; ")}. Fix those roles first.`)
    }
    savePresets(ctx, { model_presets: ctx.config.model_presets, active_model_preset: id })
  })
}

export function deleteModelPreset(ctx: Ctx, actor: UserRow, id: string): void {
  ctx.db.tx(() => {
    requireSysAdmin(ctx, actor)
    const preset = findPreset(ctx, id)
    if (ctx.config.active_model_preset === id) throw conflict(`“${preset.name}” is in use, so it can't be deleted. Use another preset first.`)
    savePresets(ctx, { model_presets: ctx.config.model_presets.filter((p) => p.id !== id), active_model_preset: ctx.config.active_model_preset })
  })
}

export function updateModelRole(ctx: Ctx, actor: UserRow, presetId: string, rawRole: string, entry: z.output<typeof modelRoleBody>): void {
  ctx.db.tx(() => {
    requireSysAdmin(ctx, actor)
    const preset = findPreset(ctx, presetId)
    if (!(LLM_ROLES as readonly string[]).includes(rawRole)) throw notFound("Model role")
    const role = rawRole as LlmRole
    if (!isValidLlmProviderName(entry.provider)) throw invalid(`"${entry.provider}" is not a valid model provider name.`)
    const hasProvider = !!ctx.db.get("SELECT 1 FROM llm_providers WHERE name = ?", entry.provider)
    if (!hasProvider && entry.provider !== preset.models[role].provider) {
      throw invalid(`Provider "${entry.provider}" has no API key configured. Add it first.`)
    }
    if (!entry.usdPerMtok && !knownModelPrice(entry.model)) {
      throw invalid(`No built-in price is known for "${entry.model}". Enter input and output prices per million tokens so budgets can be enforced.`)
    }
    const cfg: ModelConfig = { provider: entry.provider, model: entry.model }
    if (entry.effort) cfg.effort = entry.effort
    if (entry.reasoning !== undefined && entry.reasoning !== null) cfg.reasoning = entry.reasoning
    if (entry.maxTokens) cfg.max_tokens = entry.maxTokens
    if (entry.contextTokens) cfg.context_tokens = entry.contextTokens
    if (entry.usdPerMtok) cfg.usd_per_mtok = { input: entry.usdPerMtok.input, output: entry.usdPerMtok.output }
    savePresets(ctx, {
      model_presets: ctx.config.model_presets.map((p) => (p.id === presetId ? { ...p, models: { ...p.models, [role]: cfg } } : p)),
      active_model_preset: ctx.config.active_model_preset,
    })
  })
}
