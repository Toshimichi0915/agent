import { cn } from "cn"
import {
  ChevronRightIcon,
  CircleCheckIcon,
  CopyIcon,
  CpuIcon,
  KeyRoundIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  Trash2Icon,
  TriangleAlertIcon,
} from "lucide-react"
import * as React from "react"

import {
  cannotDisableReasoning,
  DEFAULT_BASE_URL,
  DEFAULT_CACHE_READ_FACTOR,
  DEFAULT_CACHE_WRITE_FACTOR,
  effectiveBaseUrl,
  isLegacyNonReasoningOpenAi,
  isValidLlmProviderName,
  LLM_APIS,
  LLM_EFFORTS,
  LLM_ROLE_DESCRIPTIONS,
  LLM_ROLE_LABELS,
  LLM_ROLES,
  MAX_MODEL_PRICE,
  modelSetupProblem,
  OPTIONAL_LLM_ROLES,
  parseBaseUrl,
  roundUsd,
  type LlmApi,
  type LlmEffort,
  type LlmRole,
  type ModelPrice,
} from "@shared/llm"
import { keyIsOptional, SEARCH_PREFIX, SERVICE_GROUPS, serviceGroup, WEB_SERVICE_IDS, WEB_SERVICES, webServiceOf, type WebServiceId } from "@shared/search"
import { roleInPreset } from "@shared/wording"
import { DialogForm, FieldBlock, FormDialog, STORED_PLACEHOLDER, useEdit } from "@/components/editors"
import {
  BlockedDialog,
  Callout,
  EmptyState,
  NOT_BLOCKED,
  PageHeader,
  Pill,
  RowButton,
  RowMenu,
  SecretInput,
  Section,
  toastResult,
  UnavailableMenuItem,
} from "@/components/shared"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { NativeSelect, NativeSelectOptGroup, NativeSelectOption } from "@/components/ui/native-select"
import { Spinner } from "@/components/ui/spinner"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { useBusy } from "@/hooks/use-busy"
import {
  clearModelRole,
  createModelPreset,
  createProvider,
  deleteModelPreset,
  deleteProvider,
  listProviderModels,
  saveProvider,
  setDefaultModelPreset,
  updateModelPreset,
  updateModelRole,
} from "@/lib/actions"
import { fullTime, plural, relTime } from "@/lib/format"
import { defaultPreset, workspacesUsing } from "@/lib/presets"
import { confirm, useDb } from "@/lib/store"
import { toast } from "@/lib/toast"
import type { ID, ModelPreset, ModelSettings, ProviderInfo, ProviderModelOption, Workspace } from "@/lib/types"

const API_LABEL: Record<LlmApi, string> = {
  anthropic: "Anthropic Messages API",
  openai_responses: "OpenAI Responses API",
  openai_chat: "OpenAI Chat Completions API",
}

const API_SHORT: Record<LlmApi, string> = {
  anthropic: "Anthropic",
  openai_responses: "OpenAI Responses",
  openai_chat: "OpenAI Chat",
}

const API_DEFAULT_NAME: Record<LlmApi, string> = {
  anthropic: "anthropic",
  openai_responses: "openai",
  openai_chat: "openai-chat",
}

const API_BASE_HINT: Record<LlmApi, string> = {
  anthropic: `Leave empty for ${DEFAULT_BASE_URL.anthropic}, or enter a compatible endpoint without /v1 (for example https://openrouter.ai/api or http://127.0.0.1:11434).`,
  openai_responses: `Leave empty for ${DEFAULT_BASE_URL.openai_responses}, or enter a compatible endpoint such as https://openrouter.ai/api/v1 or http://127.0.0.1:11434/v1.`,
  openai_chat: `Leave empty for ${DEFAULT_BASE_URL.openai_chat}, or enter a compatible endpoint such as https://openrouter.ai/api/v1 or http://127.0.0.1:11434/v1.`,
}

const ROLE_INFO: Record<LlmRole, { description: string; defaultMaxTokens: number; preferNoReasoning?: boolean }> = {
  agent: { description: LLM_ROLE_DESCRIPTIONS.agent, defaultMaxTokens: 16000 },
  subagent_fast: { description: LLM_ROLE_DESCRIPTIONS.subagent_fast, defaultMaxTokens: 8000 },
  classifier_stage1: {
    description: LLM_ROLE_DESCRIPTIONS.classifier_stage1,
    defaultMaxTokens: 8,
    preferNoReasoning: true,
  },
  classifier_stage2: {
    description: LLM_ROLE_DESCRIPTIONS.classifier_stage2,
    defaultMaxTokens: 16000,
  },
  pi_detector: {
    description: LLM_ROLE_DESCRIPTIONS.pi_detector,
    defaultMaxTokens: 16,
    preferNoReasoning: true,
  },
}

const EFFORT_LABEL: Record<LlmEffort, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
}

type ReasoningChoice = "default" | "off" | LlmEffort

function toReasoningChoice(model: ModelSettings): ReasoningChoice {
  if (model.reasoning === false) return "off"
  if (model.effort) return model.effort
  return "default"
}

function formatCacheParts(price: ModelPrice): string | null {
  const parts = [
    price.cacheRead !== undefined ? `$${price.cacheRead} read` : null,
    price.cacheWrite !== undefined ? `$${price.cacheWrite} write` : null,
  ].filter(Boolean)
  return parts.length ? parts.join(" / ") : null
}

function formatPrice(model: ModelSettings): string {
  const price = model.usdPerMtok
  if (!price) return "No price configured"
  const cache = formatCacheParts(price)
  return `$${price.input} / $${price.output} per 1M tokens${cache ? ` (cache: ${cache})` : ""}`
}

function formatOptionPrice(price: ModelPrice): string {
  const cache = formatCacheParts(price)
  return cache ? `$${price.input} / $${price.output}, cache ${cache}` : `$${price.input} / $${price.output}`
}

function parseOptionalInt(raw: string, max: number): { ok: true; value: number | null } | { ok: false; error: string } {
  const trimmed = raw.trim()
  if (!trimmed) return { ok: true, value: null }
  if (!/^\d+$/.test(trimmed)) return { ok: false, error: `Enter a whole number from 1 to ${max.toLocaleString()}.` }
  const n = Number(trimmed)
  if (!Number.isSafeInteger(n) || n < 1 || n > max) return { ok: false, error: `Enter a whole number from 1 to ${max.toLocaleString()}.` }
  return { ok: true, value: n }
}

function formatReasoning(model: ModelSettings): string {
  if (model.reasoning === false) return cannotDisableReasoning(model.model) ? "Reasoning: lowest" : "Reasoning off"
  if (model.effort) return `Reasoning: ${EFFORT_LABEL[model.effort].toLowerCase()}`
  return "Reasoning: default"
}

function ProviderForm({ item, existingNames, onDone }: { item: ProviderInfo | null; existingNames: ReadonlySet<string>; onDone: () => void }) {
  const [api, setApi] = React.useState<LlmApi | "">(item?.api ?? "")
  const [name, setName] = React.useState(item?.name ?? "")
  const [nameTouched, setNameTouched] = React.useState(!!item)
  const [apiKey, setApiKey] = React.useState("")
  const [baseUrl, setBaseUrl] = React.useState(item?.baseUrl ?? "")
  const trimmedName = name.trim()
  const invalidName = !item && !!trimmedName && !isValidLlmProviderName(trimmedName)
  const duplicate = !item && !!trimmedName && existingNames.has(trimmedName)
  const parsedUrl = parseBaseUrl(baseUrl)
  const baseUrlError = parsedUrl.ok ? null : parsedUrl.error
  const endpointChanged =
    !!item && (!item.api || (!!api && parsedUrl.ok && effectiveBaseUrl(api, parsedUrl.value) !== effectiveBaseUrl(item.api, item.baseUrl)))
  const needsKey = !item || endpointChanged

  return (
    <DialogForm
      title={item ? `Edit provider “${item.name}”` : "Add model provider"}
      description="API keys are stored encrypted. After saving they are never shown again, only replaced."
      submitLabel={item ? "Save changes" : "Add provider"}
      canSubmit={!!api && !!trimmedName && !invalidName && !duplicate && !baseUrlError && (!needsKey || !!apiKey.trim())}
      save={() => {
        if (!api) return null
        return item
          ? saveProvider(item.name, { api, apiKey: apiKey.trim() ? apiKey.trim() : null, baseUrl: baseUrl.trim() || null })
          : createProvider({ name: trimmedName, api, apiKey: apiKey.trim(), baseUrl: baseUrl.trim() || null })
      }}
      onSaved={() => {
        toast.success(item ? `Provider “${item.name}” updated` : `Provider “${trimmedName}” added`)
        onDone()
      }}
      onCancel={onDone}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <FieldBlock label="API format" htmlFor="prov-api">
          <NativeSelect
            id="prov-api"
            className="w-full"
            value={api}
            onChange={(e) => {
              const next = e.target.value as LlmApi | ""
              setApi(next)
              if (!item && !nameTouched) {
                setName(next && !existingNames.has(API_DEFAULT_NAME[next]) ? API_DEFAULT_NAME[next] : "")
              }
            }}
          >
            {(!item || !item.api) && <NativeSelectOption value="">Choose an API format…</NativeSelectOption>}
            {LLM_APIS.map((value) => (
              <NativeSelectOption key={value} value={value}>
                {API_LABEL[value]}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </FieldBlock>
        <FieldBlock
          label="Name"
          htmlFor="prov-name"
          hint={item ? "The provider name can't be changed." : "Lowercase letters, digits, - and _. For example: openai, anthropic, openrouter."}
          error={
            duplicate
              ? `A provider named “${trimmedName}” already exists. Edit it instead.`
              : invalidName
                ? "Use 1–64 lowercase letters, digits, - or _ (starting with a letter or digit)."
                : null
          }
        >
          <Input
            id="prov-name"
            value={name}
            disabled={!!item}
            maxLength={64}
            placeholder={api ? API_DEFAULT_NAME[api] : "e.g. openai"}
            className="font-mono text-[0.8125rem]"
            autoComplete="off"
            spellCheck={false}
            required
            onChange={(e) => {
              setName(e.target.value)
              setNameTouched(true)
            }}
          />
        </FieldBlock>
      </div>
      <FieldBlock
        label="API key"
        htmlFor="prov-key"
        hint={
          item
            ? !item.api
              ? "Re-enter the API key after choosing an API format. Stored keys are never sent until an endpoint is confirmed."
              : endpointChanged
                ? "Re-enter the API key because the endpoint changed. Stored keys are never sent to a different server."
                : "Stored and never shown again. Leave empty to keep it, or type a new key to replace it."
            : "Stored encrypted and never sent back to the browser. For a local server without authentication, enter any placeholder value."
        }
      >
        <SecretInput id="prov-key" value={apiKey} onChange={setApiKey} placeholder={item && !endpointChanged ? STORED_PLACEHOLDER : "Paste API key"} />
      </FieldBlock>
      <FieldBlock
        label="Base URL (optional)"
        htmlFor="prov-url"
        hint={api ? API_BASE_HINT[api] : "Choose an API format first, or enter a compatible endpoint URL."}
        error={baseUrlError}
      >
        <Input
          id="prov-url"
          value={baseUrl}
          onChange={(e) => setBaseUrl(e.target.value)}
          placeholder={api ? DEFAULT_BASE_URL[api] : "https://…"}
          maxLength={2000}
          className="font-mono text-[0.8125rem]"
          autoComplete="off"
          spellCheck={false}
        />
      </FieldBlock>
      {endpointChanged && !apiKey.trim() && (
        <Callout tone="amber">
          {item && !item.api
            ? "Choose an API format and re-enter the API key so hortus never sends a stored key to an unconfirmed server."
            : "The endpoint now points at a different server. Enter the API key again so hortus never sends a stored key to another server."}
        </Callout>
      )}
    </DialogForm>
  )
}

function SearchServiceForm({ item, configured, onDone }: { item: ProviderInfo | null; configured: ReadonlySet<string>; onDone: () => void }) {
  const available = WEB_SERVICE_IDS.filter((id) => !configured.has(`${SEARCH_PREFIX}${id}`))
  const [id, setId] = React.useState<WebServiceId>((item && webServiceOf(item.name)) || available[0] || "brave")
  const service = WEB_SERVICES[id]
  const [apiKey, setApiKey] = React.useState("")
  const [baseUrl, setBaseUrl] = React.useState(item?.baseUrl ?? "")
  const [readPages, setReadPages] = React.useState(item?.readPages ?? false)
  const [options, setOptions] = React.useState<Record<string, string>>(item?.options ?? {})
  const [removeKey, setRemoveKey] = React.useState(false)
  const parsedUrl = parseBaseUrl(baseUrl)
  const baseUrlError = parsedUrl.ok ? null : parsedUrl.error
  const endpointChanged = !!item && parsedUrl.ok && (parsedUrl.value ?? null) !== item.baseUrl
  const keyOptional = parsedUrl.ok && keyIsOptional(service, parsedUrl.value)
  const canRemoveKey = !!item?.hasKey && !endpointChanged && keyOptional
  const keepsKey = !!item?.hasKey && !endpointChanged && !(canRemoveKey && removeKey)
  const needsKey = !keyOptional && !keepsKey
  const ownServer = service.key === "self-hosted" || service.baseUrl === "required"
  const keyHint = keepsKey
    ? "Leave empty to keep the stored key, or type a new key to replace it."
    : item?.hasKey && endpointChanged
      ? keyOptional
        ? "The stored key is not kept because the address changed. Enter it again if the new server needs one."
        : "Re-enter the API key because the address changed. Stored keys are never sent to a different server."
      : keyOptional && ownServer
        ? "Only needed if your server asks for one. It is sent as a bearer token."
        : service.key === "self-hosted"
          ? `Needed for ${service.label}'s own service. A server you run yourself (enter its base URL below) may not need one.`
          : undefined
  const missingBase = service.baseUrl === "required" && !(parsedUrl.ok && parsedUrl.value)
  const missingOption = (service.options ?? []).some((option) => option.required && !options[option.id]?.trim())
  const name = `${SEARCH_PREFIX}${id}`
  const choices = item ? [id] : available
  const groups = SERVICE_GROUPS.map((group) => ({ group, ids: choices.filter((value) => serviceGroup(WEB_SERVICES[value]) === group) })).filter(
    (entry) => entry.ids.length,
  )

  return (
    <DialogForm
      title={item ? `Edit ${service.label}` : "Add search service"}
      description="API keys are stored encrypted and never shown again."
      submitLabel={item ? "Save changes" : "Add service"}
      canSubmit={!baseUrlError && !missingBase && !missingOption && (!needsKey || !!apiKey.trim())}
      save={() => {
        const body = {
          apiKey: (!removeKey && apiKey.trim()) || (item ? null : ""),
          ...(canRemoveKey && removeKey ? { clearKey: true } : {}),
          baseUrl: (service.baseUrl !== "none" && baseUrl.trim()) || null,
          ...(service.canReadPages && service.searches ? { readPages } : {}),
          ...(service.options ? { options: Object.fromEntries(service.options.map((option) => [option.id, options[option.id]?.trim() ?? ""])) } : {}),
        }
        return item ? saveProvider(name, body) : createProvider({ name, ...body })
      }}
      onSaved={() => {
        toast.success(item ? `${service.label} updated` : `${service.label} added`)
        onDone()
      }}
      onCancel={onDone}
    >
      <FieldBlock
        label="Service"
        htmlFor="search-service"
        hint={[service.note, item && "The service can't be changed. Remove it and add another instead."].filter(Boolean).join(" ") || undefined}
      >
        <NativeSelect
          id="search-service"
          className="w-full"
          value={id}
          disabled={!!item}
          onChange={(e) => {
            setId(e.target.value as WebServiceId)
            setApiKey("")
            setBaseUrl("")
            setReadPages(false)
            setOptions({})
          }}
        >
          {groups.map(({ group, ids }) => (
            <NativeSelectOptGroup key={group} label={group}>
              {ids.map((value) => (
                <NativeSelectOption key={value} value={value}>
                  {WEB_SERVICES[value].label}
                </NativeSelectOption>
              ))}
            </NativeSelectOptGroup>
          ))}
        </NativeSelect>
      </FieldBlock>
      {service.key !== "none" && !(canRemoveKey && removeKey) && (
        <FieldBlock label={keyOptional ? "API key (optional)" : "API key"} htmlFor="search-key" hint={keyHint}>
          <SecretInput id="search-key" value={apiKey} onChange={setApiKey} placeholder={keepsKey ? STORED_PLACEHOLDER : service.keyHint} />
        </FieldBlock>
      )}
      {canRemoveKey && (
        <label htmlFor="search-remove-key" className="flex items-center gap-2.5 text-sm">
          <Checkbox id="search-remove-key" checked={removeKey} onCheckedChange={(c) => setRemoveKey(!!c)} />
          Remove the stored key and use {service.label} without one
        </label>
      )}
      {service.options?.map((option) => {
        const fieldId = `search-option-${option.id}`
        const value = options[option.id] ?? ""
        const change = (next: string) => setOptions((all) => ({ ...all, [option.id]: next }))
        return (
          <FieldBlock
            key={option.id}
            label={option.required || option.choices ? option.label : `${option.label} (optional)`}
            htmlFor={fieldId}
            hint={option.hint ?? (option.default && !option.choices ? `Leave empty to use ${option.default}.` : undefined)}
          >
            {option.choices ? (
              <NativeSelect id={fieldId} className="w-full" value={value || option.default} onChange={(e) => change(e.target.value)}>
                {option.choices.map((choice) => (
                  <NativeSelectOption key={choice} value={choice}>
                    {choice}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            ) : (
              <Input
                id={fieldId}
                value={value}
                onChange={(e) => change(e.target.value)}
                placeholder={option.default}
                maxLength={200}
                className="font-mono text-[0.8125rem]"
                autoComplete="off"
                spellCheck={false}
                required={option.required}
              />
            )}
          </FieldBlock>
        )
      })}
      {service.baseUrl !== "none" && (
        <FieldBlock
          label={service.baseUrl === "required" ? "Base URL" : "Base URL (optional)"}
          htmlFor="search-url"
          hint={service.baseUrl === "required" ? `The address of your ${service.label} server.` : `Leave empty to use ${service.label}'s own address.`}
          error={baseUrlError}
        >
          <Input
            id="search-url"
            value={baseUrl}
            onChange={(e) => setBaseUrl(e.target.value)}
            placeholder={service.baseUrl === "required" ? "https://search.example.com" : ""}
            maxLength={2000}
            className="font-mono text-[0.8125rem]"
            autoComplete="off"
            spellCheck={false}
            required={service.baseUrl === "required"}
          />
        </FieldBlock>
      )}
      {service.canReadPages && service.searches && (
        <label htmlFor="search-read-pages" className="flex items-start gap-2.5 text-sm">
          <Checkbox id="search-read-pages" checked={readPages} onCheckedChange={(c) => setReadPages(!!c)} className="mt-0.5" />
          <span className="space-y-0.5">
            <span className="block font-medium">Also read pages hortus can't read itself</span>
            <span className="block text-xs text-muted-foreground">
              When a public site refuses hortus, shows its text only with JavaScript or sends a PDF, the page address is sent to {service.label} to read it.
              Each page may be billed.
            </span>
          </span>
        </label>
      )}
    </DialogForm>
  )
}

function ModelRoleForm({
  preset,
  usedBy,
  role,
  providers,
  onDone,
}: {
  preset: ModelPreset
  usedBy: Workspace[]
  role: LlmRole
  providers: ProviderInfo[]
  onDone: () => void
}) {
  const current = preset.models[role]
  const label = LLM_ROLE_LABELS[role]
  const info = ROLE_INFO[role]
  const [provider, setProvider] = React.useState(current?.provider ?? providers.find((p) => p.api !== null)?.name ?? providers[0]?.name ?? "")
  const [model, setModel] = React.useState(current?.model ?? "")
  const [reasoning, setReasoning] = React.useState<ReasoningChoice>(current ? toReasoningChoice(current) : info.preferNoReasoning ? "off" : "default")
  const [maxTokens, setMaxTokens] = React.useState(current?.maxTokens != null ? String(current.maxTokens) : "")
  const [contextTokens, setContextTokens] = React.useState(current?.contextTokens != null ? String(current.contextTokens) : "")
  const [inputUsd, setInputUsd] = React.useState(current?.usdPerMtok != null ? String(current.usdPerMtok.input) : "")
  const [outputUsd, setOutputUsd] = React.useState(current?.usdPerMtok != null ? String(current.usdPerMtok.output) : "")
  const [cacheReadUsd, setCacheReadUsd] = React.useState(current?.usdPerMtok?.cacheRead !== undefined ? String(current.usdPerMtok.cacheRead) : "")
  const [cacheWriteUsd, setCacheWriteUsd] = React.useState(current?.usdPerMtok?.cacheWrite !== undefined ? String(current.usdPerMtok.cacheWrite) : "")
  const [inputPriceError, setInputPriceError] = React.useState<string | null>(null)
  const [outputPriceError, setOutputPriceError] = React.useState<string | null>(null)
  const [cacheReadError, setCacheReadError] = React.useState<string | null>(null)
  const [cacheWriteError, setCacheWriteError] = React.useState<string | null>(null)
  const [maxTokensError, setMaxTokensError] = React.useState<string | null>(null)
  const [contextError, setContextError] = React.useState<string | null>(null)
  const [remote, setRemote] = React.useState<ProviderModelOption[] | null>(null)
  const [autoFillSource, setAutoFillSource] = React.useState<"provider" | "catalog" | null>(null)
  const [filter, setFilter] = React.useState("")
  const [loading, setLoading] = React.useState(false)
  const [loadError, setLoadError] = React.useState<string | null>(null)
  const loadAbort = React.useRef<AbortController | null>(null)
  const loadSeq = React.useRef(0)
  const inputPriceRef = React.useRef<HTMLInputElement>(null)
  const priceHintId = React.useId()

  const selectedProvider = providers.find((p) => p.name === provider) ?? null
  const selectedProviderName = selectedProvider?.api ? selectedProvider.name : null
  const trimmedModel = model.trim()
  const loadedOption = remote?.find((m) => m.id === trimmedModel) ?? null
  const parsedMaxPreview = parseOptionalInt(maxTokens, 1_000_000)
  const effectiveMax = parsedMaxPreview.ok ? (parsedMaxPreview.value ?? info.defaultMaxTokens) : null
  const reasoningAlwaysOn = cannotDisableReasoning(model)
  const lowBudgetWithReasoning =
    info.preferNoReasoning && !isLegacyNonReasoningOpenAi(model) && (reasoningAlwaysOn || reasoning !== "off") && effectiveMax !== null && effectiveMax < 256
  const filtered = React.useMemo(() => {
    if (!remote) return []
    const q = filter.trim().toLowerCase()
    return q ? remote.filter((m) => m.id.toLowerCase().includes(q)) : remote
  }, [remote, filter])

  const cancelLoad = React.useCallback(() => {
    loadAbort.current?.abort()
    loadAbort.current = null
    loadSeq.current++
  }, [])

  const loadModels = React.useCallback(async (targetProvider: string) => {
    loadAbort.current?.abort()
    const controller = new AbortController()
    loadAbort.current = controller
    const seq = ++loadSeq.current
    setLoading(true)
    setLoadError(null)
    const r = await listProviderModels(targetProvider, controller.signal)
    if (loadSeq.current !== seq || controller.signal.aborted) return
    setLoading(false)
    if (!r.ok) {
      setLoadError(r.error)
      return
    }
    setRemote(r.value)
    setFilter("")
    if (r.value.length === 0) setLoadError(`“${targetProvider}” returned an empty model list. You can still type a model ID manually.`)
  }, [])

  React.useEffect(() => {
    if (!selectedProviderName) {
      cancelLoad()
      setLoading(false)
      setRemote(null)
      setAutoFillSource(null)
      setLoadError(null)
      setFilter("")
      return
    }
    void loadModels(selectedProviderName)
    return cancelLoad
  }, [selectedProviderName, loadModels, cancelLoad])

  const clearPriceErrors = () => {
    setInputPriceError(null)
    setOutputPriceError(null)
    setCacheReadError(null)
    setCacheWriteError(null)
  }

  const applyPrice = (price: ModelPrice | undefined, source: "provider" | "catalog" | null) => {
    clearPriceErrors()
    if (price) {
      setInputUsd(String(price.input))
      setOutputUsd(String(price.output))
      setCacheReadUsd(price.cacheRead !== undefined ? String(price.cacheRead) : "")
      setCacheWriteUsd(price.cacheWrite !== undefined ? String(price.cacheWrite) : "")
      setAutoFillSource(source)
    } else {
      setInputUsd("")
      setOutputUsd("")
      setCacheReadUsd("")
      setCacheWriteUsd("")
      setAutoFillSource(null)
    }
  }

  const onPriceChange = (field: "input" | "output" | "cacheRead" | "cacheWrite", value: string) => {
    setAutoFillSource(null)
    if (field === "input") {
      setInputUsd(value)
      setInputPriceError(null)
    } else if (field === "output") {
      setOutputUsd(value)
      setOutputPriceError(null)
    } else if (field === "cacheRead") {
      setCacheReadUsd(value)
      setCacheReadError(null)
    } else {
      setCacheWriteUsd(value)
      setCacheWriteError(null)
    }
  }

  const pickRemote = (id: string) => {
    if (!id) return
    setModel(id)
    setContextError(null)
    const entry = remote?.find((m) => m.id === id) ?? null
    setContextTokens(entry?.contextTokens ? String(entry.contextTokens) : "")
    applyPrice(entry?.usdPerMtok, entry?.usdPerMtok ? (entry.priceSource ?? "provider") : null)
  }

  const parsePriceField = (raw: string): { ok: true; value: number } | { ok: false; error: string } => {
    const trimmed = raw.trim()
    if (!/^(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(trimmed)) {
      return { ok: false, error: `Enter a number from 0 to ${MAX_MODEL_PRICE.toLocaleString()}.` }
    }
    const n = Number(trimmed)
    if (!Number.isFinite(n) || n < 0 || n > MAX_MODEL_PRICE) {
      return { ok: false, error: `Enter a number from 0 to ${MAX_MODEL_PRICE.toLocaleString()}.` }
    }
    return { ok: true, value: n === 0 ? 0 : n }
  }

  const defaultReadPct = Math.round(DEFAULT_CACHE_READ_FACTOR * 100)
  const defaultWritePct = Math.round(DEFAULT_CACHE_WRITE_FACTOR * 100)
  const parsedInput = inputUsd.trim() !== "" ? parsePriceField(inputUsd) : null
  const validInput = parsedInput?.ok ? parsedInput.value : null
  const cacheReadPlaceholder = validInput !== null ? String(roundUsd(validInput * DEFAULT_CACHE_READ_FACTOR)) : `${defaultReadPct}% of input`
  const cacheWritePlaceholder = validInput !== null ? String(roundUsd(validInput * DEFAULT_CACHE_WRITE_FACTOR)) : `${defaultWritePct}% of input`
  const defaultCacheHint = `Leaving cache read or cache write empty defaults to ${defaultReadPct}% and ${defaultWritePct}% of the input price.`
  const loadedPrice = loadedOption?.usdPerMtok ?? null
  const priceDiffersFromLoaded =
    !!loadedPrice &&
    (inputUsd.trim() !== String(loadedPrice.input) ||
      outputUsd.trim() !== String(loadedPrice.output) ||
      cacheReadUsd.trim() !== (loadedPrice.cacheRead !== undefined ? String(loadedPrice.cacheRead) : "") ||
      cacheWriteUsd.trim() !== (loadedPrice.cacheWrite !== undefined ? String(loadedPrice.cacheWrite) : ""))
  const priceHint =
    autoFillSource === "catalog"
      ? `Auto-filled from models.dev. Edit any field to override. ${defaultCacheHint}`
      : autoFillSource === "provider"
        ? `Auto-filled from ${provider}. Edit any field to override. ${defaultCacheHint}`
        : `Enter input and output prices (use 0 for local or free models) so spending limits work. ${defaultCacheHint}`

  return (
    <DialogForm
      title={`Configure ${label} in “${preset.name}”`}
      description={
        usedBy.length
          ? `${info.description} “${preset.name}” is used by ${plural(usedBy.length, "workspace")}, so a change applies to their new requests right away, including in sessions already running.`
          : info.description
      }
      submitLabel="Save model"
      canSubmit={!!provider.trim() && !!model.trim()}
      noValidate
      save={() => {
        let valid = true
        const hasIn = inputUsd.trim() !== ""
        const hasOut = outputUsd.trim() !== ""
        const hasCacheRead = cacheReadUsd.trim() !== ""
        const hasCacheWrite = cacheWriteUsd.trim() !== ""
        let usdPerMtok: ModelPrice | null = null
        clearPriceErrors()
        const inRes = hasIn ? parsePriceField(inputUsd) : null
        const outRes = hasOut ? parsePriceField(outputUsd) : null
        const readRes = hasCacheRead ? parsePriceField(cacheReadUsd) : null
        const writeRes = hasCacheWrite ? parsePriceField(cacheWriteUsd) : null
        if (!inRes) {
          setInputPriceError("Enter an input price (0 for local or free models).")
          valid = false
        } else if (!inRes.ok) {
          setInputPriceError(inRes.error)
          valid = false
        }
        if (!outRes) {
          setOutputPriceError("Enter an output price (0 for local or free models).")
          valid = false
        } else if (!outRes.ok) {
          setOutputPriceError(outRes.error)
          valid = false
        }
        if (readRes && !readRes.ok) {
          setCacheReadError(readRes.error)
          valid = false
        }
        if (writeRes && !writeRes.ok) {
          setCacheWriteError(writeRes.error)
          valid = false
        }
        if (valid && inRes?.ok && outRes?.ok) {
          usdPerMtok = {
            input: inRes.value,
            output: outRes.value,
            ...(readRes?.ok ? { cacheRead: readRes.value } : {}),
            ...(writeRes?.ok ? { cacheWrite: writeRes.value } : {}),
          }
        }

        const parsedMax = parseOptionalInt(maxTokens, 1_000_000)
        if (!parsedMax.ok) {
          setMaxTokensError(parsedMax.error)
          valid = false
        } else {
          setMaxTokensError(null)
        }

        const parsedCtx = parseOptionalInt(contextTokens, 10_000_000)
        if (!parsedCtx.ok) {
          setContextError(parsedCtx.error)
          valid = false
        } else {
          setContextError(null)
        }

        if (!valid || !parsedMax.ok || !parsedCtx.ok || !usdPerMtok) return null
        return updateModelRole(preset.id, role, {
          provider: provider.trim(),
          model: model.trim(),
          reasoning: reasoning === "off" ? false : reasoning === "default" ? null : true,
          effort: reasoning === "off" || reasoning === "default" ? null : reasoning,
          maxTokens: parsedMax.value,
          contextTokens: parsedCtx.value,
          usdPerMtok,
        })
      }}
      onSaved={() => {
        toast.success(`${label} model updated in “${preset.name}”`)
        onDone()
      }}
      onCancel={onDone}
    >
      <FieldBlock
        label="Provider"
        htmlFor="mr-provider"
        hint={
          !selectedProvider
            ? provider
              ? `Add an API key for “${provider}” on the AI & models page, or pick another configured provider.`
              : "Add a model provider on the AI & models page first."
            : !selectedProvider.api
              ? `Choose an API format for “${selectedProvider.name}” on the AI & models page before loading models or using it.`
              : undefined
        }
      >
        <NativeSelect
          id="mr-provider"
          className="w-full"
          value={provider}
          disabled={providers.length === 0 && !provider}
          onChange={(e) => {
            const next = e.target.value
            if (next === provider) return
            cancelLoad()
            setLoading(false)
            setProvider(next)
            setRemote(null)
            setAutoFillSource(null)
            setLoadError(null)
            setFilter("")
          }}
        >
          {!selectedProvider && (
            <NativeSelectOption value={provider}>{provider ? `${provider} (no API key yet)` : "No model providers configured"}</NativeSelectOption>
          )}
          {providers.map((p) => (
            <NativeSelectOption key={p.name} value={p.name}>
              {p.name} ({p.api ? API_SHORT[p.api] : "no API format"})
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </FieldBlock>

      <div className="space-y-2">
        <FieldBlock label="Model ID" htmlFor="mr-model" hint="Choose a model loaded from the provider below, or type any model ID manually.">
          <Input
            id="mr-model"
            value={model}
            maxLength={200}
            onChange={(e) => {
              setModel(e.target.value)
              setAutoFillSource(null)
            }}
            placeholder={remote?.[0]?.id ?? "Enter a model ID"}
            className="font-mono text-[0.8125rem]"
            autoComplete="off"
            spellCheck={false}
            required
          />
        </FieldBlock>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!selectedProviderName || loading}
            onClick={() => void (selectedProviderName && loadModels(selectedProviderName))}
          >
            {loading ? <Spinner decorative /> : <RefreshCwIcon />}
            {loading ? "Loading…" : remote ? "Reload models" : "Load models"}
          </Button>
          {loadError && (
            <p role="alert" className="min-w-0 text-xs [overflow-wrap:anywhere] text-destructive">
              {loadError}
            </p>
          )}
        </div>
      </div>

      {remote && remote.length > 0 && (
        <div className="space-y-2 rounded-lg border bg-muted/30 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p role="status" className="min-w-0 text-xs font-medium [overflow-wrap:anywhere] text-muted-foreground">
              Loaded {remote.length} {remote.length === 1 ? "model" : "models"} from {provider}
            </p>
            {remote.length > 15 && (
              <Input
                aria-label="Filter loaded models"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") e.preventDefault()
                }}
                placeholder="Filter models…"
                className="h-7 w-full font-mono text-xs sm:w-48"
              />
            )}
          </div>
          <NativeSelect
            aria-label="Choose a loaded model"
            className="w-full"
            value={filtered.some((m) => m.id === trimmedModel) ? trimmedModel : ""}
            onChange={(e) => pickRemote(e.target.value)}
          >
            <NativeSelectOption value="">{filtered.length ? `Select a model (${filtered.length} shown)…` : "No models match that filter"}</NativeSelectOption>
            {filtered.map((m) => (
              <NativeSelectOption key={m.id} value={m.id}>
                {m.id}
                {m.usdPerMtok ? ` (${formatOptionPrice(m.usdPerMtok)})` : ""}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      )}

      <FieldBlock
        label="Reasoning"
        htmlFor="mr-reasoning"
        hint={
          info.preferNoReasoning
            ? "Use Off for fast checks. If the chosen model cannot turn reasoning off, raise Max output tokens below so its answer is not cut off."
            : "Models that don't support reasoning ignore this setting."
        }
      >
        <NativeSelect id="mr-reasoning" className="w-full" value={reasoning} onChange={(e) => setReasoning(e.target.value as ReasoningChoice)}>
          <NativeSelectOption value="default">Default</NativeSelectOption>
          <NativeSelectOption value="off">Off (lowest supported)</NativeSelectOption>
          {LLM_EFFORTS.map((value) => (
            <NativeSelectOption key={value} value={value}>
              {EFFORT_LABEL[value]}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </FieldBlock>

      {lowBudgetWithReasoning && (
        <Callout tone="amber">
          {reasoningAlwaysOn
            ? `“${model.trim()}” cannot turn reasoning off, and ${effectiveMax} output tokens is likely to be used up by reasoning before it can answer. Raise Max output tokens (for example to 512) or pick a model that supports disabling reasoning.`
            : `With reasoning enabled, ${effectiveMax} output tokens is likely to be used up before the model can answer. Set Reasoning to Off or raise Max output tokens (for example to 512).`}
        </Callout>
      )}

      <fieldset className="min-w-0 space-y-2">
        <legend className="sr-only">Pricing per million tokens</legend>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span aria-hidden="true" className="text-sm font-medium">
            Pricing
          </span>
          {loadedPrice && priceDiffersFromLoaded && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-auto px-2 py-0.5 text-xs"
              onClick={() => {
                inputPriceRef.current?.focus()
                applyPrice(loadedPrice, loadedOption?.priceSource ?? "provider")
                if (!contextTokens.trim() && loadedOption?.contextTokens) {
                  setContextTokens(String(loadedOption.contextTokens))
                  setContextError(null)
                }
              }}
            >
              {inputUsd.trim() === "" && outputUsd.trim() === "" ? "Use loaded price" : "Reset to loaded price"}
            </Button>
          )}
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <FieldBlock label="Input $/1M tokens" htmlFor="mr-in-usd" error={inputPriceError}>
            <Input
              ref={inputPriceRef}
              id="mr-in-usd"
              type="text"
              inputMode="decimal"
              value={inputUsd}
              placeholder="e.g. 0"
              aria-describedby={priceHintId}
              autoComplete="off"
              onChange={(e) => onPriceChange("input", e.target.value)}
            />
          </FieldBlock>
          <FieldBlock label="Output $/1M tokens" htmlFor="mr-out-usd" error={outputPriceError}>
            <Input
              id="mr-out-usd"
              type="text"
              inputMode="decimal"
              value={outputUsd}
              placeholder="e.g. 0"
              aria-describedby={priceHintId}
              autoComplete="off"
              onChange={(e) => onPriceChange("output", e.target.value)}
            />
          </FieldBlock>
          <FieldBlock label="Cache read $/1M tokens (optional)" htmlFor="mr-cache-read-usd" error={cacheReadError}>
            <Input
              id="mr-cache-read-usd"
              type="text"
              inputMode="decimal"
              value={cacheReadUsd}
              placeholder={cacheReadPlaceholder}
              aria-describedby={priceHintId}
              autoComplete="off"
              onChange={(e) => onPriceChange("cacheRead", e.target.value)}
            />
          </FieldBlock>
          <FieldBlock label="Cache write $/1M tokens (optional)" htmlFor="mr-cache-write-usd" error={cacheWriteError}>
            <Input
              id="mr-cache-write-usd"
              type="text"
              inputMode="decimal"
              value={cacheWriteUsd}
              placeholder={cacheWritePlaceholder}
              aria-describedby={priceHintId}
              autoComplete="off"
              onChange={(e) => onPriceChange("cacheWrite", e.target.value)}
            />
          </FieldBlock>
        </div>
        <p id={priceHintId} className="text-xs [overflow-wrap:anywhere] text-muted-foreground">
          {priceHint}
        </p>
      </fieldset>

      <div className="grid gap-4 sm:grid-cols-2">
        <FieldBlock
          label="Max output tokens (optional)"
          htmlFor="mr-max-tok"
          hint={
            role === "pi_detector"
              ? "Leave empty for the default (16 for checks; web summaries always allow at least 4,096 and session titles at least 4,096)."
              : `Leave empty for the default (${info.defaultMaxTokens.toLocaleString()}).`
          }
          error={maxTokensError}
        >
          <Input
            id="mr-max-tok"
            type="text"
            inputMode="numeric"
            value={maxTokens}
            placeholder={String(info.defaultMaxTokens)}
            autoComplete="off"
            onChange={(e) => {
              setMaxTokens(e.target.value)
              setMaxTokensError(null)
            }}
          />
        </FieldBlock>
        <FieldBlock label="Context window (optional)" htmlFor="mr-ctx-tok" hint="Tokens; leave empty for 1,000,000." error={contextError}>
          <Input
            id="mr-ctx-tok"
            type="text"
            inputMode="numeric"
            value={contextTokens}
            placeholder="1000000"
            autoComplete="off"
            onChange={(e) => {
              setContextTokens(e.target.value)
              setContextError(null)
            }}
          />
        </FieldBlock>
      </div>
    </DialogForm>
  )
}

const usesAgentModel = (role: LlmRole, m: ModelSettings | null) => !m && OPTIONAL_LLM_ROLES.includes(role)

const roleProblem = (m: ModelSettings | null, readyProviders: ReadonlySet<string>, missingApiProviders: ReadonlySet<string>) =>
  modelSetupProblem(m && { provider: m.provider, hasPrice: !!m.usdPerMtok }, readyProviders, missingApiProviders)

function providerUsage(presets: ModelPreset[], provider: string): string {
  const parts = presets.flatMap((p) => {
    const n = LLM_ROLES.filter((role) => p.models[role]?.provider === provider).length
    if (!n) return []
    return [n === LLM_ROLES.length ? `all roles in “${p.name}”` : `${n} of ${LLM_ROLES.length} roles in “${p.name}”`]
  })
  return parts.length ? `Used by ${parts.join(", ")}` : "Not used by any preset"
}

function copyName(presets: ModelPreset[], name: string): string {
  const taken = new Set(presets.map((p) => p.name.toLowerCase()))
  const base = name.replace(/ \(copy(?: \d+)?\)$/, "")
  for (let i = 1; ; i++) {
    const suffix = i === 1 ? " (copy)" : ` (copy ${i})`
    const candidate = `${Array.from(base)
      .slice(0, 48 - suffix.length)
      .join("")
      .trimEnd()}${suffix}`
    if (!taken.has(candidate.toLowerCase())) return candidate
  }
}

type PresetDraft = { item: ModelPreset | null; copyFrom: ID; name: string; description?: string; systemAdminsOnly?: boolean; duplicate?: boolean }

function PresetForm({ draft, presets, onDone }: { draft: PresetDraft; presets: ModelPreset[]; onDone: (createdId?: ID) => void }) {
  const { item } = draft
  const [name, setName] = React.useState(item?.name ?? draft.name)
  const [description, setDescription] = React.useState(item?.description ?? draft.description ?? "")
  const [source, setSource] = React.useState(draft.copyFrom)
  const [systemAdminsOnly, setSystemAdminsOnly] = React.useState(item?.systemAdminsOnly ?? draft.systemAdminsOnly ?? false)
  const trimmed = name.trim()
  const duplicate = !!trimmed && presets.some((p) => p.id !== item?.id && p.name.toLowerCase() === trimmed.toLowerCase())
  const sourceName = presets.find((p) => p.id === draft.copyFrom)?.name ?? ""
  return (
    <DialogForm<ID | undefined>
      title={item ? `Edit preset “${item.name}”` : draft.duplicate ? `Duplicate preset “${sourceName}”` : "New model preset"}
      description={
        item
          ? "Change the preset's name, description and who can choose it. Its models stay the same, and workspaces using it keep it."
          : draft.duplicate
            ? `The new preset starts with the same models and settings as “${sourceName}”; change them after creating it.`
            : "A preset saves a model for each role under one name. It starts as a copy of another preset; change its models after creating it."
      }
      submitLabel={item ? "Save changes" : "Create preset"}
      canSubmit={!!trimmed && !duplicate}
      save={async () => {
        if (item) {
          const r = await updateModelPreset(item.id, { name: trimmed, description, systemAdminsOnly })
          return r.ok ? { ok: true, value: undefined } : r
        }
        return createModelPreset({ name: trimmed, description, systemAdminsOnly, copyFrom: source })
      }}
      onSaved={(createdId) => {
        toast.success(item ? `Preset “${trimmed}” saved` : `Preset “${trimmed}” created`)
        onDone(createdId)
      }}
      onCancel={() => onDone()}
    >
      <FieldBlock
        label="Name"
        htmlFor="mp-name"
        hint="For example: Economy, High quality, Local only."
        error={duplicate ? `A preset named “${trimmed}” already exists.` : null}
      >
        <Input id="mp-name" value={name} maxLength={48} autoComplete="off" required onChange={(e) => setName(e.target.value)} />
      </FieldBlock>
      <FieldBlock label="Description (optional)" htmlFor="mp-desc" hint="Shown to Workspace Admins when they choose a preset.">
        <Textarea id="mp-desc" value={description} maxLength={200} rows={2} onChange={(e) => setDescription(e.target.value)} />
      </FieldBlock>
      <div className="flex items-start justify-between gap-4 rounded-lg border px-3.5 py-3">
        <div className="min-w-0 space-y-0.5">
          <label htmlFor="mp-ws-admins" className="text-sm font-medium">
            Workspace Admins can choose this preset
          </label>
          <p id="mp-ws-admins-hint" className="text-xs text-muted-foreground">
            Turn off to keep it for workspaces a System Admin sets, for example a preset with expensive models. Workspaces already using it keep it, and every
            workspace can still use it through the default if it is the default.
          </p>
        </div>
        <Switch id="mp-ws-admins" aria-describedby="mp-ws-admins-hint" checked={!systemAdminsOnly} onCheckedChange={(v) => setSystemAdminsOnly(!v)} />
      </div>
      {!item && !draft.duplicate && (
        <FieldBlock label="Copy models from" htmlFor="mp-source" hint="The new preset starts with the same model for every role.">
          <NativeSelect id="mp-source" className="w-full" value={source} onChange={(e) => setSource(e.target.value)}>
            {presets.map((p) => (
              <NativeSelectOption key={p.id} value={p.id}>
                {p.name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </FieldBlock>
      )}
    </DialogForm>
  )
}

function WorkspaceNames({ items }: { items: Workspace[] }) {
  const shown = items.slice(0, 8)
  return (
    <ul className="list-disc space-y-0.5 pl-5">
      {shown.map((w) => (
        <li key={w.id}>{w.name}</li>
      ))}
      {items.length > shown.length && <li>and {plural(items.length - shown.length, "more workspace")}</li>}
    </ul>
  )
}

function PresetItem({
  preset: p,
  isDefault,
  usedBy,
  readyProviders,
  missingApiProviders,
  expanded,
  onToggle,
  onEditRole,
  onEdit,
  onDuplicate,
  onMakeDefault,
  onDelete,
}: {
  preset: ModelPreset
  isDefault: boolean
  usedBy: Workspace[]
  readyProviders: ReadonlySet<string>
  missingApiProviders: ReadonlySet<string>
  expanded: boolean
  onToggle: () => void
  onEditRole: (role: LlmRole) => void
  onEdit: () => void
  onDuplicate: () => void
  onMakeDefault: () => void
  onDelete: () => void
}) {
  const usage =
    usedBy.length === 0
      ? "Not used by any workspace"
      : usedBy.length <= 3
        ? `Used by ${usedBy.map((w) => w.name).join(", ")}`
        : `Used by ${plural(usedBy.length, "workspace")}`
  const problems = LLM_ROLES.filter((role) => !usesAgentModel(role, p.models[role]) && roleProblem(p.models[role], readyProviders, missingApiProviders)).length
  const agent = p.models.agent
  const rolesId = `preset-${p.id}-roles`
  return (
    <li>
      <div className="flex items-start gap-2 px-2 py-2">
        <button
          type="button"
          aria-expanded={expanded}
          aria-controls={rolesId}
          onClick={onToggle}
          className="flex min-w-0 flex-1 items-start gap-2 rounded-lg px-2 py-1.5 text-left outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ChevronRightIcon aria-hidden className={cn("mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform", expanded && "rotate-90")} />
          <span className="min-w-0 flex-1 space-y-0.5">
            <span className="flex flex-wrap items-center gap-1.5">
              <span className="text-sm font-medium break-all">{p.name}</span>
              {isDefault && (
                <Pill tone="emerald" icon={<CircleCheckIcon />}>
                  Default
                </Pill>
              )}
              {p.systemAdminsOnly && <Pill>Only System Admins can choose</Pill>}
              {problems > 0 && (
                <Pill tone="amber" icon={<TriangleAlertIcon />}>
                  {problems === 1 ? "1 role needs setup" : `${problems} roles need setup`}
                </Pill>
              )}
            </span>
            {p.description && <span className="block text-[0.8125rem] [overflow-wrap:anywhere] text-muted-foreground">{p.description}</span>}
            <span className="block font-mono text-xs break-all text-muted-foreground">
              Agent: {agent ? `${agent.provider} / ${agent.model}` : "not configured"}
            </span>
            <span className="block text-xs [overflow-wrap:anywhere] text-muted-foreground">{usage}</span>
          </span>
        </button>
        <RowMenu label={`Actions for preset ${p.name}`}>
          {!isDefault &&
            (problems > 0 ? (
              <UnavailableMenuItem why="Fix the roles that need setup first">
                <CircleCheckIcon /> Make default
              </UnavailableMenuItem>
            ) : (
              <DropdownMenuItem onSelect={onMakeDefault}>
                <CircleCheckIcon /> Make default
              </DropdownMenuItem>
            ))}
          <DropdownMenuItem onSelect={onEdit}>
            <PencilIcon /> Edit details
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={onDuplicate}>
            <CopyIcon /> Duplicate
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          {isDefault ? (
            <UnavailableMenuItem why="Make another preset the default first">
              <Trash2Icon /> Delete
            </UnavailableMenuItem>
          ) : (
            <DropdownMenuItem variant="destructive" onSelect={onDelete}>
              <Trash2Icon /> Delete
            </DropdownMenuItem>
          )}
        </RowMenu>
      </div>
      {expanded && (
        <ul id={rolesId} aria-label={`Models in ${p.name}`} className="mx-2 mb-3 divide-y rounded-lg border bg-muted/20 sm:mx-4">
          {LLM_ROLES.map((role) => {
            const m = p.models[role]
            const label = LLM_ROLE_LABELS[role]
            const noApi = !!m && missingApiProviders.has(m.provider)
            const noKey = !!m && !noApi && !readyProviders.has(m.provider)
            const noPrice = !!m && !m.usdPerMtok
            const optional = OPTIONAL_LLM_ROLES.includes(role)
            return (
              <li key={role} className="flex flex-col gap-2 px-3 py-3 sm:flex-row sm:items-start sm:gap-3">
                <div className="mt-0.5 hidden size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground sm:flex">
                  <CpuIcon className="size-4" />
                </div>
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-sm font-medium">{label}</span>
                    {!m && !optional && (
                      <Pill tone="amber" icon={<TriangleAlertIcon />}>
                        Not configured
                      </Pill>
                    )}
                    {optional && <Pill>Optional</Pill>}
                    {noApi && (
                      <Pill tone="amber" icon={<TriangleAlertIcon />}>
                        API format required
                      </Pill>
                    )}
                    {noKey && (
                      <Pill tone="amber" icon={<TriangleAlertIcon />}>
                        No API key
                      </Pill>
                    )}
                    {noPrice && (
                      <Pill tone="amber" icon={<TriangleAlertIcon />}>
                        Price required
                      </Pill>
                    )}
                  </div>
                  <p className="text-xs text-muted-foreground">{ROLE_INFO[role].description}</p>
                  {m ? (
                    <>
                      <p className="font-mono text-xs break-all text-foreground">
                        {m.provider} / {m.model}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        {formatReasoning(m)} · {formatPrice(m)}
                        {m.maxTokens ? ` · max ${m.maxTokens.toLocaleString()} out` : ""}
                        {m.contextTokens ? ` · ${m.contextTokens.toLocaleString()} ctx` : ""}
                      </p>
                    </>
                  ) : optional ? (
                    <p className="text-xs text-foreground">Uses the Agent model{agent ? ` (${agent.model})` : ""}.</p>
                  ) : (
                    <p className="text-xs text-muted-foreground">No model selected yet.</p>
                  )}
                </div>
                <div className="flex shrink-0 flex-wrap gap-1.5 sm:justify-end">
                  {optional && m && (
                    <RowButton
                      variant="ghost"
                      size="sm"
                      aria-label={`Use the Agent model for ${label} in ${p.name}`}
                      onClick={async () => toastResult(await clearModelRole(p.id, role), `${label} now use the Agent model`)}
                    >
                      Use Agent model
                    </RowButton>
                  )}
                  <RowButton
                    variant="outline"
                    size="sm"
                    aria-label={`${m || !optional ? "Edit" : "Choose"} ${label} model in ${p.name}`}
                    onClick={() => onEditRole(role)}
                  >
                    {m || !optional ? "Edit" : "Choose"}
                  </RowButton>
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </li>
  )
}

export function AiModels() {
  const db = useDb()
  const admin = db.admin
  const editProvider = useEdit<ProviderInfo>()
  const editRole = useEdit<{ presetId: ID; role: LlmRole }>()
  const editPreset = useEdit<PresetDraft>()
  const editSearch = useEdit<ProviderInfo>()
  const [expanded, setExpanded] = React.useState<ReadonlySet<ID>>(() => new Set([db.defaultModelPreset]))
  const [blocked, setBlocked] = React.useState(NOT_BLOCKED)
  const [, run] = useBusy()

  if (!admin) return null

  const llmProviders = admin.providers.filter((p) => p.kind === "llm")
  const providerNames = new Set(llmProviders.map((p) => p.name))
  const readyProviders = new Set(llmProviders.filter((p) => p.api !== null).map((p) => p.name))
  const missingApiProviders = new Set(llmProviders.filter((p) => p.api === null).map((p) => p.name))
  const searchServices = admin.providers
    .flatMap((p) => {
      const id = webServiceOf(p.name)
      return id ? [{ ...p, id }] : []
    })
    .sort((a, b) => WEB_SERVICE_IDS.indexOf(a.id) - WEB_SERVICE_IDS.indexOf(b.id))
  const presets = db.modelPresets
  const fallback = defaultPreset(db)
  const usedPresets = presets.filter((p) => p.id === fallback.id || workspacesUsing(db, p.id).length > 0)
  const missing = usedPresets.flatMap((p) => {
    const roles = LLM_ROLES.filter(
      (role) => !usesAgentModel(role, p.models[role]) && roleProblem(p.models[role], readyProviders, missingApiProviders) !== null,
    ).map((role) => LLM_ROLE_LABELS[role])
    return roles.length ? [{ preset: p, roles }] : []
  })
  const rolePreset = editRole.item ? presets.find((p) => p.id === editRole.item!.presetId) : undefined

  const usedBy = (name: string) =>
    presets.flatMap((p) => LLM_ROLES.filter((role) => p.models[role]?.provider === name).map((role) => roleInPreset(role, p.name)))

  const toggle = (id: ID, open?: boolean) =>
    setExpanded((cur) => {
      const next = new Set(cur)
      if (open ?? !next.has(id)) next.add(id)
      else next.delete(id)
      return next
    })

  const makeDefault = (p: ModelPreset) =>
    run(async () => {
      const following = db.workspaces.filter((w) => !w.modelPresetId || !presets.some((x) => x.id === w.modelPresetId))
      const okd = await confirm({
        title: `Make “${p.name}” the default preset?`,
        description: following.length ? (
          <>
            <p>
              These workspaces use the default and will switch from “{fallback.name}” to “{p.name}” for new requests, including in sessions already running:
            </p>
            <WorkspaceNames items={following} />
            <p>New workspaces will also use “{p.name}”.</p>
          </>
        ) : (
          `No workspace uses the default right now. New workspaces will use “${p.name}”.`
        ),
        confirmText: "Make default",
      })
      if (okd) toastResult(await setDefaultModelPreset(p.id), `“${p.name}” is now the default preset`)
    })

  const removePreset = (p: ModelPreset) =>
    run(async () => {
      const pinned = db.workspaces.filter((w) => w.modelPresetId === p.id)
      const okd = await confirm({
        title: `Delete preset “${p.name}”?`,
        description: pinned.length ? (
          <>
            <p>These workspaces use it and will switch to the default preset “{fallback.name}” for new requests, including in sessions already running:</p>
            <WorkspaceNames items={pinned} />
            <p>This can't be undone.</p>
          </>
        ) : (
          "No workspace uses it. This can't be undone."
        ),
        confirmText: "Delete preset",
        destructive: true,
      })
      if (okd) toastResult(await deleteModelPreset(p.id), `Preset “${p.name}” deleted`)
    })

  const removeProvider = (p: ProviderInfo) => {
    const uses = usedBy(p.name)
    if (uses.length) {
      return setBlocked({
        open: true,
        title: `“${p.name}” can't be deleted yet`,
        description:
          "These roles still use it. Switch them to another provider, then delete it. Deleting a preset that isn't the default also removes its roles.",
        items: uses,
      })
    }
    void run(async () => {
      const okd = await confirm({
        title: `Delete provider “${p.name}”?`,
        description: "Its stored API key is destroyed and cannot be recovered.",
        confirmText: "Delete provider",
        destructive: true,
      })
      if (!okd) return
      const r = await deleteProvider(p.name)
      const blockers = r.ok ? undefined : (r.details as { blockers?: string[] } | undefined)?.blockers
      if (blockers?.length)
        setBlocked({
          open: true,
          title: `“${p.name}” can't be deleted yet`,
          description: "These roles still use it. Switch them to another provider first. Deleting a preset that isn't the default also removes its roles.",
          items: blockers,
        })
      else toastResult(r, `Provider “${p.name}” deleted`)
    })
  }

  const removeSearch = (p: ProviderInfo, label: string) =>
    run(async () => {
      const okd = await confirm({
        title: `Remove ${label}?`,
        description:
          searchServices.length === 1
            ? "Its stored API key is destroyed, and web search stops working until another service is added."
            : "Its stored API key is destroyed.",
        confirmText: "Remove service",
        destructive: true,
      })
      if (okd) toastResult(await deleteProvider(p.name), `${label} removed`)
    })

  return (
    <>
      <PageHeader
        title="AI & models"
        description="Configure LLM provider API keys and custom endpoints, and save sets of models as presets."
        actions={
          <Button onClick={() => editProvider.open()}>
            <PlusIcon /> Add provider
          </Button>
        }
      />

      {missing.length > 0 && (
        <div className="mb-6">
          <Callout tone="amber" title="Models need setup">
            <p>Some presets that workspaces use have roles that need setup. Add a provider API key below and configure each role so agents can run.</p>
            <ul className="mt-1 list-disc space-y-0.5 pl-5">
              {missing.map(({ preset: p, roles }) => (
                <li key={p.id}>
                  {p.name}: {roles.join(", ")}
                </li>
              ))}
            </ul>
          </Callout>
        </div>
      )}

      <Section
        title="Model providers"
        description="API keys and endpoints for OpenAI Responses, OpenAI Chat Completions, or Anthropic Messages compatible services."
      >
        {llmProviders.length === 0 ? (
          <EmptyState
            icon={<KeyRoundIcon />}
            title="No model providers configured"
            description="Add an OpenAI, Anthropic, OpenRouter, or self-hosted endpoint API key so agents can run."
          />
        ) : (
          <ul className="divide-y rounded-xl border bg-card">
            {llmProviders.map((p) => {
              return (
                <li key={p.name} className="flex items-start gap-3 px-4 py-3">
                  <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
                    <KeyRoundIcon className="size-4" />
                  </div>
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-mono text-sm font-medium break-all">{p.name}</span>
                      {p.api ? (
                        <Pill>{API_SHORT[p.api]}</Pill>
                      ) : (
                        <Pill tone="amber" icon={<TriangleAlertIcon />}>
                          API format required
                        </Pill>
                      )}
                    </div>
                    <p className="text-xs text-muted-foreground" title={fullTime(p.updated)}>
                      {providerUsage(presets, p.name)} · updated {relTime(p.updated)}
                    </p>
                    {p.baseUrl && (
                      <p className="text-xs text-muted-foreground">
                        Base URL <span className="font-mono break-all">{p.baseUrl}</span>
                      </p>
                    )}
                  </div>
                  <RowMenu label={`Actions for ${p.name}`}>
                    <DropdownMenuItem onSelect={() => editProvider.open(p)}>
                      <PencilIcon /> Edit
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem variant="destructive" onSelect={() => removeProvider(p)}>
                      <Trash2Icon /> Delete
                    </DropdownMenuItem>
                  </RowMenu>
                </li>
              )
            })}
          </ul>
        )}
      </Section>

      <Section
        title="Model presets"
        description="A preset saves a model for each role under one name. Workspaces use the default preset unless a Workspace Admin picks another one in the workspace's AI models settings. Changes are saved to hortusd.json and apply to new requests immediately."
        actions={
          <Button variant="outline" size="sm" onClick={() => editPreset.open({ item: null, copyFrom: fallback.id, name: "" })}>
            <PlusIcon /> New preset
          </Button>
        }
      >
        <ul className="divide-y rounded-xl border bg-card">
          {presets.map((p) => (
            <PresetItem
              key={p.id}
              preset={p}
              isDefault={p.id === fallback.id}
              usedBy={workspacesUsing(db, p.id)}
              readyProviders={readyProviders}
              missingApiProviders={missingApiProviders}
              expanded={expanded.has(p.id)}
              onToggle={() => toggle(p.id)}
              onEditRole={(role) => editRole.open({ presetId: p.id, role })}
              onEdit={() => editPreset.open({ item: p, copyFrom: p.id, name: p.name })}
              onDuplicate={() =>
                editPreset.open({
                  item: null,
                  copyFrom: p.id,
                  name: copyName(presets, p.name),
                  description: p.description,
                  systemAdminsOnly: p.systemAdminsOnly,
                  duplicate: true,
                })
              }
              onMakeDefault={() => void makeDefault(p)}
              onDelete={() => void removePreset(p)}
            />
          ))}
        </ul>
      </Section>

      <Section
        title="Web search"
        description="The agent's web search asks these services one after another, top to bottom, until one answers; the order is fixed. Services marked “Reads pages” also open pages that refuse hortus, need JavaScript or are PDFs."
        actions={
          searchServices.length < WEB_SERVICE_IDS.length && (
            <Button id="search-add-btn" variant="outline" size="sm" onClick={() => editSearch.open()}>
              <PlusIcon /> Add service
            </Button>
          )
        }
      >
        {searchServices.length === 0 ? (
          <EmptyState
            icon={<SearchIcon />}
            title="No search service"
            description="Add a search service such as Brave Search, Tavily, Exa, your own SearXNG, or DuckDuckGo, which needs no API key, to let agents search the web."
          />
        ) : (
          <ul className="divide-y rounded-xl border bg-card">
            {searchServices.map((p) => {
              const label = WEB_SERVICES[p.id].label
              return (
                <li key={p.name} className="flex items-start gap-3 px-4 py-3">
                  <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
                    <SearchIcon className="size-4" />
                  </div>
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-sm font-medium">{label}</span>
                      {p.readPages && <Pill tone="sky">Reads pages</Pill>}
                    </div>
                    <p className="text-xs text-muted-foreground" title={fullTime(p.updated)}>
                      Updated {relTime(p.updated)}
                    </p>
                    {p.baseUrl && (
                      <p className="text-xs text-muted-foreground">
                        Base URL <span className="font-mono break-all">{p.baseUrl}</span>
                      </p>
                    )}
                    {WEB_SERVICES[p.id].options
                      ?.filter((option) => p.options[option.id])
                      .map((option) => (
                        <p key={option.id} className="text-xs text-muted-foreground">
                          {option.label} <span className="font-mono break-all">{p.options[option.id]}</span>
                        </p>
                      ))}
                  </div>
                  <RowMenu label={`Actions for ${label}`}>
                    <DropdownMenuItem onSelect={() => editSearch.open(p)}>
                      <PencilIcon /> Edit
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem variant="destructive" onSelect={() => void removeSearch(p, label)}>
                      <Trash2Icon /> Remove
                    </DropdownMenuItem>
                  </RowMenu>
                </li>
              )
            })}
          </ul>
        )}
      </Section>

      <FormDialog {...editProvider.dialog}>
        <ProviderForm key={editProvider.item?.name ?? "__new__"} item={editProvider.item} existingNames={providerNames} onDone={editProvider.close} />
      </FormDialog>
      <FormDialog {...editRole.dialog} open={editRole.dialog.open && !!rolePreset}>
        {editRole.item && rolePreset && (
          <ModelRoleForm
            key={`${rolePreset.id}:${editRole.item.role}`}
            preset={rolePreset}
            usedBy={workspacesUsing(db, rolePreset.id)}
            role={editRole.item.role}
            providers={llmProviders}
            onDone={editRole.close}
          />
        )}
      </FormDialog>
      <FormDialog
        className="sm:max-w-md"
        {...editPreset.dialog}
        open={editPreset.dialog.open && (!editPreset.item?.item || presets.some((p) => p.id === editPreset.item!.item!.id))}
      >
        {editPreset.item && (
          <PresetForm
            key={`${editPreset.item.item?.id ?? "new"}:${editPreset.item.copyFrom}:${editPreset.item.name}`}
            draft={editPreset.item}
            presets={presets}
            onDone={(createdId) => {
              editPreset.close()
              if (createdId) toggle(createdId, true)
            }}
          />
        )}
      </FormDialog>
      <FormDialog className="sm:max-w-md" {...editSearch.dialog}>
        <SearchServiceForm
          key={editSearch.item?.name ?? "__new__"}
          item={editSearch.item}
          configured={new Set(searchServices.map((p) => p.name))}
          onDone={editSearch.close}
        />
      </FormDialog>
      <BlockedDialog state={blocked} onOpenChange={(open) => setBlocked((s) => ({ ...s, open }))} />
    </>
  )
}
