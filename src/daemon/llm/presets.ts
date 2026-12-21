import type { z } from "zod"

import type { createModelPresetBody, modelPresetBody, modelRoleBody } from "../../shared/api.ts"
import {
  defaultApiForProvider,
  isEmbeddingProvider,
  isSearchProvider,
  isValidLlmProviderName,
  LLM_ROLE_LABELS,
  LLM_ROLES,
  modelSetupProblem,
  OPTIONAL_LLM_ROLES,
  type LlmRole,
} from "../../shared/llm.ts"
import type { ModelPreset, ModelSettings } from "../../shared/model.ts"
import { roleInPreset } from "../../shared/wording.ts"
import { changedSettings, editConfig, type Config } from "../config.ts"
import type { Ctx } from "../context.ts"
import { getWorkspace, isMember, isSysAdmin, isWorkspaceAdmin, requireActive, requireSysAdmin } from "../core/acl.ts"
import { newId, openJson } from "../crypto.ts"
import type { UserRow } from "../db/rows.ts"
import { conflict, forbidden, invalid, notFound } from "../errors.ts"
import { configPrice, normZero, type ModelConfig, type ProviderConfig } from "./types.ts"

type StoredPreset = Config["model_presets"][number]

const defaultPreset = (ctx: Ctx) => ctx.config.model_presets.find((preset) => preset.id === ctx.config.default_model_preset)!

export function presetFor(ctx: Ctx, workspaceId: string | null): StoredPreset {
  const chosen = workspaceId
    ? ctx.db.get<{ model_preset_id: string | null }>("SELECT model_preset_id FROM workspaces WHERE id = ?", workspaceId)?.model_preset_id
    : null
  return (chosen && ctx.config.model_presets.find((preset) => preset.id === chosen)) || defaultPreset(ctx)
}

export const modelsFor = (ctx: Ctx, workspaceId: string | null) => presetFor(ctx, workspaceId).models

export const providerUses = (ctx: Ctx, provider: string): string[] =>
  ctx.config.model_presets.flatMap((preset) =>
    LLM_ROLES.filter((role) => preset.models[role]?.provider === provider).map((role) => roleInPreset(role, preset.name)),
  )

function settingsView(m: ModelConfig | null): ModelSettings | null {
  if (!m) return null
  return {
    provider: m.provider,
    model: m.model,
    effort: m.effort ?? null,
    reasoning: m.reasoning ?? null,
    maxTokens: m.max_tokens ?? null,
    contextTokens: m.context_tokens ?? null,
    usdPerMtok: m.usd_per_mtok ? configPrice(m.usd_per_mtok) : null,
  }
}

export function presetsView(ctx: Ctx): { modelPresets: ModelPreset[]; defaultModelPreset: string } {
  const states = providerStates(ctx)
  return {
    modelPresets: ctx.config.model_presets.map((preset) => ({
      id: preset.id,
      name: preset.name,
      description: preset.description,
      systemAdminsOnly: preset.system_admins_only,
      needsSetup: setupProblems(preset, states).length > 0,
      models: Object.fromEntries(LLM_ROLES.map((role) => [role, settingsView(preset.models[role])])) as Record<LlmRole, ModelSettings | null>,
    })),
    defaultModelPreset: ctx.config.default_model_preset,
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

function editPreset(ctx: Ctx, id: string, change: (preset: StoredPreset) => StoredPreset): void {
  editConfig(ctx, (config) => {
    if (!config.model_presets.some((preset) => preset.id === id)) {
      throw conflict(`Nothing was saved, because this preset is no longer in ${ctx.paths.config}. Restart hortusd to load the settings from the file.`)
    }
    config.model_presets = config.model_presets.map((preset) => (preset.id === id ? change(preset) : preset))
  })
}

function providerStates(ctx: Ctx): { ready: Set<string>; missingApi: Set<string> } {
  const ready = new Set<string>()
  const missingApi = new Set<string>()
  for (const row of ctx.db.all<{ name: string; encrypted_config: Buffer }>("SELECT name, encrypted_config FROM llm_providers")) {
    if (isSearchProvider(row.name) || isEmbeddingProvider(row.name)) continue
    const cfg = openJson<ProviderConfig>(ctx.key, row.encrypted_config)
    if (cfg.api ?? defaultApiForProvider(row.name)) ready.add(row.name)
    else missingApi.add(row.name)
  }
  return { ready, missingApi }
}

function setupProblems(preset: StoredPreset, states: { ready: ReadonlySet<string>; missingApi: ReadonlySet<string> }): string[] {
  return LLM_ROLES.flatMap((role) => {
    const m = preset.models[role]
    if (!m && OPTIONAL_LLM_ROLES.includes(role)) return []
    const problem = modelSetupProblem(m && { provider: m.provider, hasPrice: !!m.usd_per_mtok }, states.ready, states.missingApi)
    if (problem === "not configured") return [`${LLM_ROLE_LABELS[role]} has no model configured`]
    if (problem === "no API format") return [`${LLM_ROLE_LABELS[role]} uses “${m!.provider}”, which has no API format configured`]
    if (problem === "no API key") return [`${LLM_ROLE_LABELS[role]} uses “${m!.provider}”, which has no API key`]
    if (problem === "no price") return [`${LLM_ROLE_LABELS[role]} has no price for “${m!.model}”`]
    return []
  })
}

function requireReady(ctx: Ctx, preset: StoredPreset, actor: UserRow): void {
  const problems = setupProblems(preset, providerStates(ctx))
  if (problems.length) {
    const next = isSysAdmin(actor) ? "Fix those roles under Admin → AI & models first." : "Ask a System Admin to fix those roles first."
    throw invalid(`“${preset.name}” can't be used yet: ${problems.join("; ")}. ${next}`)
  }
}

export function checkPresetChoice(ctx: Ctx, actor: UserRow, presetId: string, current: string | null): void {
  const preset = ctx.config.model_presets.find((p) => p.id === presetId)
  if (!preset) throw invalid("That model preset no longer exists. Reload the page and choose another one.")
  if (preset.system_admins_only && !isSysAdmin(actor) && current !== presetId)
    throw forbidden(`Only a System Admin can choose “${preset.name}” for a workspace.`)
  if (current !== presetId) requireReady(ctx, preset, actor)
}

export function setWorkspaceModelPreset(ctx: Ctx, actor: UserRow, workspaceId: string, presetId: string | null): void {
  ctx.db.tx(() => {
    const live = requireActive(ctx, actor.id)
    const w = getWorkspace(ctx, workspaceId)
    if (!w || (!isSysAdmin(live) && !isMember(ctx, live.id, w))) throw notFound("Workspace")
    if (!isSysAdmin(live) && !isWorkspaceAdmin(ctx, live.id, w)) throw forbidden("Only a Workspace Admin can choose the AI models for this workspace.")
    if (presetId) checkPresetChoice(ctx, live, presetId, w.model_preset_id)
    ctx.db.run("UPDATE workspaces SET model_preset_id = ? WHERE id = ?", presetId, workspaceId)
  })
}

export function createModelPreset(ctx: Ctx, actor: UserRow, input: z.output<typeof createModelPresetBody>): string {
  let id = ""
  ctx.db.tx(() => {
    requireSysAdmin(ctx, actor)
    const source = ctx.config.model_presets.find((p) => p.id === input.copyFrom)
    if (!source) throw invalid("The preset to copy models from no longer exists. Reload the page and choose another one.")
    checkName(ctx, input.name, null)
    id = newId("mp")
    const preset: StoredPreset = {
      id,
      name: input.name,
      description: input.description ?? "",
      system_admins_only: input.systemAdminsOnly ?? false,
      models: structuredClone(source.models),
    }
    editConfig(ctx, (config) => {
      config.model_presets = [...config.model_presets, preset]
    })
  })
  return id
}

export function updateModelPreset(ctx: Ctx, actor: UserRow, id: string, input: z.output<typeof modelPresetBody>): void {
  ctx.db.tx(() => {
    requireSysAdmin(ctx, actor)
    const preset = findPreset(ctx, id)
    checkName(ctx, input.name, id)
    const changed = changedSettings(preset, {
      name: input.name,
      description: input.description ?? preset.description,
      system_admins_only: input.systemAdminsOnly ?? preset.system_admins_only,
    })
    editPreset(ctx, id, (p) => ({ ...p, ...changed }))
  })
}

export function setDefaultModelPreset(ctx: Ctx, actor: UserRow, id: string): void {
  ctx.db.tx(() => {
    requireSysAdmin(ctx, actor)
    requireReady(ctx, findPreset(ctx, id), actor)
    editConfig(ctx, (config) => {
      config.default_model_preset = id
    })
  })
}

export function deleteModelPreset(ctx: Ctx, actor: UserRow, id: string): void {
  ctx.db.tx(() => {
    requireSysAdmin(ctx, actor)
    const preset = findPreset(ctx, id)
    if (ctx.config.default_model_preset === id)
      throw conflict(`“${preset.name}” is the default preset, so it can't be deleted. Make another preset the default first.`)
    ctx.db.run("UPDATE workspaces SET model_preset_id = NULL WHERE model_preset_id = ?", id)
    editConfig(ctx, (config) => {
      config.model_presets = config.model_presets.filter((p) => p.id !== id)
    })
  })
}

export function clearModelRole(ctx: Ctx, actor: UserRow, presetId: string, rawRole: string): void {
  ctx.db.tx(() => {
    requireSysAdmin(ctx, actor)
    findPreset(ctx, presetId)
    if (!(OPTIONAL_LLM_ROLES as readonly string[]).includes(rawRole)) throw invalid("Only optional models can be left empty. Choose another model instead.")
    editPreset(ctx, presetId, (p) => ({ ...p, models: { ...p.models, [rawRole]: null } }))
  })
}

export function updateModelRole(ctx: Ctx, actor: UserRow, presetId: string, rawRole: string, entry: z.output<typeof modelRoleBody>): void {
  ctx.db.tx(() => {
    requireSysAdmin(ctx, actor)
    const preset = findPreset(ctx, presetId)
    if (!(LLM_ROLES as readonly string[]).includes(rawRole)) throw notFound("Model role")
    const role = rawRole as LlmRole
    if (!isValidLlmProviderName(entry.provider)) throw invalid(`"${entry.provider}" is not a valid model provider name.`)
    const states = providerStates(ctx)
    if (!states.ready.has(entry.provider) && entry.provider !== preset.models[role]?.provider) {
      if (states.missingApi.has(entry.provider)) {
        throw invalid(`Provider "${entry.provider}" has no API format configured. Edit it and choose an API format first.`)
      }
      throw invalid(`Provider "${entry.provider}" has no API key configured. Add it first.`)
    }
    if (!entry.usdPerMtok) {
      throw invalid("Enter input and output prices per million tokens (use 0 for local or free models) so budgets can be enforced.")
    }
    const { input, output, cacheRead, cacheWrite } = entry.usdPerMtok
    const cfg: ModelConfig = {
      provider: entry.provider,
      model: entry.model,
      usd_per_mtok: {
        input: normZero(input),
        output: normZero(output),
        ...(cacheRead != null ? { cache_read: normZero(cacheRead) } : {}),
        ...(cacheWrite != null ? { cache_write: normZero(cacheWrite) } : {}),
      },
    }
    if (entry.effort) cfg.effort = entry.effort
    if (entry.reasoning !== undefined && entry.reasoning !== null) cfg.reasoning = entry.reasoning
    if (entry.maxTokens) cfg.max_tokens = entry.maxTokens
    if (entry.contextTokens) cfg.context_tokens = entry.contextTokens
    editPreset(ctx, presetId, (p) => ({ ...p, models: { ...p.models, [role]: cfg } }))
  })
}
