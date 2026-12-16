import {
  BlocksIcon,
  ChevronDownIcon,
  DatabaseIcon,
  HashIcon,
  PencilIcon,
  PlusIcon,
  RefreshCwIcon,
  RotateCwIcon,
  SearchIcon,
  Trash2Icon,
  TriangleAlertIcon,
} from "lucide-react"
import * as React from "react"
import { Link } from "react-router"

import {
  AccessFields,
  DialogForm,
  FieldBlock,
  FormDialog,
  IntegrityField,
  STORED_PLACEHOLDER,
  StringListEditor,
  useEdit,
  type Pending,
} from "@/components/editors"
import {
  BlockedDialog,
  Callout,
  ConfBadge,
  CopyButton,
  DATA_SOURCE_KIND_NAME,
  EmptyState,
  IntegrityBadge,
  Mono,
  NOT_BLOCKED,
  PageHeader,
  Pill,
  PLATFORM_NAME,
  PLATFORMS,
  RevealDialog,
  RowMenu,
  SecretInput,
  toastResult,
  type Reveal,
  type Tone,
} from "@/components/shared"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"
import { useBusy } from "@/hooks/use-busy"
import {
  deleteDataSource,
  deleteIntegration,
  deleteTriggerChannel,
  getDataSourceSearchStatus,
  reindexDataSourceSearch,
  rotateDataSourceToken,
  saveDataSource,
  saveIntegration,
  saveTriggerChannel,
  syncDataSource,
} from "@/lib/actions"
import { plural, relTime } from "@/lib/format"
import { ownerLabel, principalName } from "@/lib/perms"
import { confirm, useDb } from "@/lib/store"
import { toast } from "@/lib/toast"
import type {
  Confidentiality,
  DataSource,
  DataSourceReindexMode,
  DataSourceSearchState,
  DataSourceSearchStatus,
  ID,
  Integration,
  Integrity,
  Platform,
  Principal,
  Snapshot,
  TriggerChannel,
  TriggerMode,
} from "@/lib/types"

const accessList = (db: Snapshot, acl: Principal[]) => acl.map((p) => principalName(db, p)).join(", ") || "nobody"

type ConfigField = { key: string; label: string; secret?: boolean; optional?: boolean; multiline?: boolean; placeholder?: string; hint?: string }

const API_BASE: ConfigField = {
  key: "api_base",
  label: "API base URL",
  optional: true,
  placeholder: "https://",
  hint: "Only for a self-hosted server or a proxy; leave empty for the public service. If you change it, type the secrets again: stored secrets are never sent to a different server.",
}
const INTEGRATION_FIELDS: Record<Platform, ConfigField[]> = {
  slack: [
    { key: "bot_token", label: "Bot token", secret: true, placeholder: "xoxb-…" },
    { key: "signing_secret", label: "Signing secret", secret: true },
    { key: "team_id", label: "Team ID", optional: true, placeholder: "T0123ABCD" },
    API_BASE,
  ],
  discord: [
    { key: "bot_token", label: "Bot token", secret: true },
    { key: "application_id", label: "Application ID", optional: true },
    { key: "public_key", label: "Public key", optional: true },
    API_BASE,
  ],
  github: [
    { key: "app_id", label: "App ID", placeholder: "123456" },
    { key: "private_key", label: "Private key (PEM)", secret: true, multiline: true, placeholder: "-----BEGIN RSA PRIVATE KEY-----" },
    { key: "webhook_secret", label: "Webhook secret", secret: true, optional: true },
    API_BASE,
  ],
}

function IntegrationForm({ item, free, onDone }: { item: Integration | null; free: Platform[]; onDone: () => void }) {
  const [platforms] = React.useState(item ? [item.platform] : free)
  const [platform, setPlatform] = React.useState(platforms[0])
  const [name, setName] = React.useState(item?.name ?? "")
  const [values, setValues] = React.useState<Record<string, string>>(() =>
    Object.fromEntries(Object.entries(item?.config ?? {}).map(([key, value]) => [key, value ?? ""])),
  )
  const fields = INTEGRATION_FIELDS[platform]
  return (
    <DialogForm
      title={item ? `Edit ${item.name}` : "Connect a platform"}
      description="Secrets are stored encrypted. After saving they are never shown again, only replaced."
      submitLabel={item ? "Save changes" : "Connect"}
      save={() =>
        saveIntegration({
          id: item?.id ?? null,
          platform,
          name,
          config: Object.fromEntries(fields.map((f) => [f.key, f.secret && item && !values[f.key] ? null : (values[f.key] ?? "").trim()])),
        })
      }
      onSaved={() => {
        toast.success(item ? "Integration updated" : `${PLATFORM_NAME[platform]} connected`)
        onDone()
      }}
      onCancel={onDone}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <FieldBlock label="Platform" htmlFor="int-platform" hint={item ? "The platform can't be changed." : "One connection per platform."}>
          <NativeSelect
            id="int-platform"
            className="w-full"
            value={platform}
            disabled={!!item}
            onChange={(e) => {
              setPlatform(e.target.value as Platform)
              setValues({})
            }}
          >
            {platforms.map((p) => (
              <NativeSelectOption key={p} value={p}>
                {PLATFORM_NAME[p]}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </FieldBlock>
        <FieldBlock label="Name" htmlFor="int-name">
          <Input id="int-name" value={name} maxLength={64} onChange={(e) => setName(e.target.value)} placeholder={`Acme ${PLATFORM_NAME[platform]}`} required />
        </FieldBlock>
      </div>
      {fields.map((f) => {
        const stored = !!item && !!f.secret && f.key in item.config
        const field = { id: `int-${f.key}`, value: values[f.key] ?? "", placeholder: stored ? STORED_PLACEHOLDER : f.placeholder }
        const set = (value: string) => setValues((s) => ({ ...s, [f.key]: value }))
        return (
          <FieldBlock
            key={f.key}
            label={f.optional ? `${f.label} (optional)` : f.label}
            htmlFor={field.id}
            hint={stored ? "Stored and never shown again. Leave empty to keep it, or type a new value to replace it." : f.hint}
          >
            {f.multiline ? (
              <Textarea
                {...field}
                rows={4}
                spellCheck={false}
                autoComplete="off"
                onChange={(e) => set(e.target.value)}
                className="max-h-40 overflow-y-auto font-mono text-xs md:text-xs"
              />
            ) : f.secret ? (
              <SecretInput {...field} onChange={set} />
            ) : (
              <Input {...field} onChange={(e) => set(e.target.value)} className="font-mono text-[0.8125rem]" autoComplete="off" spellCheck={false} />
            )}
          </FieldBlock>
        )
      })}
    </DialogForm>
  )
}

export function Integrations() {
  const db = useDb()
  const edit = useEdit<Integration>()
  const [blocked, setBlocked] = React.useState(NOT_BLOCKED)
  const [, run] = useBusy()
  const free = PLATFORMS.filter((p) => !db.integrations.some((i) => i.platform === p))
  const usedBy = (i: Integration) => [
    ...db.dataSources.filter((d) => d.integrationId === i.id).map((d) => `data source “${d.name}”`),
    ...db.triggerChannels.filter((t) => t.integrationId === i.id).map((t) => `chat trigger “${t.name}”`),
  ]

  const remove = (i: Integration) =>
    run(async () => {
      const okd = await confirm({
        title: `Disconnect “${i.name}”?`,
        description: `Its stored ${PLATFORM_NAME[i.platform]} secrets are destroyed and cannot be recovered.${i.platform === "github" ? "" : ` Everyone's ${PLATFORM_NAME[i.platform]} DM notification channels are removed.`}`,
        confirmText: "Disconnect",
        destructive: true,
      })
      if (!okd) return
      const r = await deleteIntegration(i.id)
      const blockers = r.ok ? undefined : (r.details as { blockers?: string[] } | undefined)?.blockers
      if (blockers?.length)
        setBlocked({
          open: true,
          title: `“${i.name}” can't be disconnected yet`,
          description: "It is still used by the items below. Delete them first, then disconnect it.",
          items: blockers,
        })
      else toastResult(r, `${PLATFORM_NAME[i.platform]} disconnected`)
    })

  return (
    <>
      <PageHeader
        title="Integrations"
        description="Connections to Slack, Discord and GitHub, used by data sources, chat triggers and direct-message notifications. One connection per platform."
        actions={
          <Button onClick={() => edit.open()} disabled={free.length === 0}>
            <PlusIcon /> Connect
          </Button>
        }
      />
      {db.integrations.length === 0 ? (
        <EmptyState
          icon={<BlocksIcon />}
          title="Nothing connected"
          description="Connect a chat or code platform to sync data sources, start sessions from chat and send direct-message notifications."
        />
      ) : (
        <ul className="divide-y rounded-xl border bg-card">
          {db.integrations.map((i) => {
            const uses = usedBy(i)
            return (
              <li key={i.id} className="flex items-start gap-3 px-4 py-3">
                <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
                  <BlocksIcon className="size-4" />
                </div>
                <div className="min-w-0 flex-1">
                  <p className="flex flex-wrap items-center gap-1.5 text-sm font-medium">
                    {i.name} <Pill>{PLATFORM_NAME[i.platform]}</Pill>
                  </p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {uses.length ? `Used by ${uses.join(", ")}` : "Not used by any data source or chat trigger"} · updated {relTime(i.updated)}
                  </p>
                  {i.config.api_base && (
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      API base <span className="font-mono break-all">{i.config.api_base}</span>
                    </p>
                  )}
                </div>
                <RowMenu label={`Actions for ${i.name}`}>
                  <DropdownMenuItem onSelect={() => edit.open(i)}>
                    <PencilIcon /> Edit
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem variant="destructive" onSelect={() => void remove(i)}>
                    <Trash2Icon /> Disconnect
                  </DropdownMenuItem>
                </RowMenu>
              </li>
            )
          })}
        </ul>
      )}
      {free.length === 0 && <p className="mt-2 text-xs text-muted-foreground">Slack, Discord and GitHub are all connected. Edit a connection to change it.</p>}
      <FormDialog {...edit.dialog}>
        <IntegrationForm item={edit.item} free={free} onDone={edit.close} />
      </FormDialog>
      <BlockedDialog state={blocked} onOpenChange={(open) => setBlocked((s) => ({ ...s, open }))} />
    </>
  )
}

type ManagedDataSource = DataSource & { kind: Exclude<DataSource["kind"], "workspace_logs"> }
type Source = { channels?: string[]; guild_id?: string; repo?: string; include?: string[] }

const GITHUB_INCLUDE = [
  ["issues", "Issues"],
  ["pulls", "Pull requests"],
] as const
const NEW_SOURCE: Record<ManagedDataSource["kind"], Source> = {
  push: {},
  slack: { channels: [] },
  discord: { channels: [] },
  github: { repo: "", include: GITHUB_INCLUDE.map(([key]) => key) },
}
const CHANNEL_ID = {
  slack: { label: "Slack channel ID", placeholder: "C0123ABCD", hint: "In Slack, open the channel's details and copy the ID at the bottom." },
  discord: { label: "Discord channel ID", placeholder: "112233445566778899", hint: "In Discord, right-click the channel and choose Copy Channel ID." },
  github: { label: "Repository", placeholder: "acme/api", hint: "In the form owner/repository." },
}
const pushEndpoint = (db: Snapshot, id: ID) => `${db.consoleUrl}/api/data-sources/${id}/documents`

function DataSourceForm({
  item,
  onDone,
  onToken,
}: {
  item: ManagedDataSource | null
  onDone: () => void
  onToken: (id: ID, name: string, token: string) => void
}) {
  const db = useDb()
  const [name, setName] = React.useState(item?.name ?? "")
  const [kind, setKind] = React.useState(item?.kind ?? "push")
  const [source, setSource] = React.useState<Source>(() => (item ? (JSON.parse(item.sourceConfig) as Source) : NEW_SOURCE.push))
  const [confidentiality, setConfidentiality] = React.useState<Confidentiality>(item?.confidentiality ?? "PRIVATE")
  const [integrity, setIntegrity] = React.useState<Integrity>(item?.integrity ?? "TAINTED")
  const [acl, setAcl] = React.useState(item?.acl ?? [])
  const channels = React.useRef<Pending<string>>(null)
  const patch = (next: Source) => setSource((s) => ({ ...s, ...next }))
  return (
    <DialogForm
      title={item ? `Edit ${item.name}` : "New data source"}
      description="Once it exists, Workspace Admins can turn it on for workspaces whose members are all allowed to read it."
      submitLabel={item ? "Save changes" : "Create data source"}
      save={() => {
        const listed = channels.current?.flush()
        if (listed === null) return null
        const integrationId = db.integrations.find((i) => i.platform === kind)?.id ?? null
        return saveDataSource({
          id: item?.id ?? null,
          kind,
          name,
          integrationId,
          confidentiality,
          integrity,
          acl,
          sourceConfig: JSON.stringify(listed ? { ...source, channels: listed } : source),
        })
      }}
      onSaved={(saved) => {
        onDone()
        if (saved.id && saved.token) onToken(saved.id, name.trim(), saved.token)
        else toast.success(item ? "Data source updated" : "Data source created")
      }}
      onCancel={onDone}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <FieldBlock label="Name" htmlFor="data-source-name" hint="Shown to the agent. Letters, digits, ., - and _.">
          <Input
            id="data-source-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="eng-handbook"
            className="font-mono text-[0.8125rem]"
            autoComplete="off"
            required
          />
        </FieldBlock>
        <FieldBlock label="Source" htmlFor="data-source-kind" hint={item ? "The source can't be changed later." : undefined}>
          <NativeSelect
            id="data-source-kind"
            className="w-full"
            value={kind}
            disabled={!!item}
            onChange={(e) => {
              const next = e.target.value as ManagedDataSource["kind"]
              setKind(next)
              setSource(NEW_SOURCE[next])
            }}
          >
            <NativeSelectOption value="push">Push API (send documents over HTTP)</NativeSelectOption>
            {PLATFORMS.map((p) => {
              const integration = db.integrations.find((i) => i.platform === p)
              return (
                <NativeSelectOption key={p} value={p} disabled={!integration}>
                  {integration
                    ? `${PLATFORM_NAME[p]} sync, through ${integration.name}`
                    : `${PLATFORM_NAME[p]} sync (connect ${PLATFORM_NAME[p]} under Integrations first)`}
                </NativeSelectOption>
              )
            })}
          </NativeSelect>
        </FieldBlock>
      </div>
      {kind === "push" && !item && (
        <Callout>
          After you create it, hortus shows a push token once. Your systems send documents with that token; hortus never fetches anything itself.
        </Callout>
      )}
      {kind === "github" && (
        <>
          <FieldBlock label={CHANNEL_ID.github.label} htmlFor="data-source-repo" hint={CHANNEL_ID.github.hint}>
            <Input
              id="data-source-repo"
              value={source.repo ?? ""}
              onChange={(e) => patch({ repo: e.target.value })}
              placeholder={CHANNEL_ID.github.placeholder}
              className="font-mono text-[0.8125rem]"
              autoComplete="off"
              required
            />
          </FieldBlock>
          <FieldBlock label="What to sync">
            <div role="group" className="flex flex-wrap gap-4">
              {GITHUB_INCLUDE.map(([key, label]) => (
                <label key={key} className="flex cursor-pointer items-center gap-2 text-sm">
                  <Checkbox
                    checked={!!source.include?.includes(key)}
                    onCheckedChange={(checked) =>
                      patch({ include: GITHUB_INCLUDE.map(([k]) => k).filter((k) => (k === key ? checked === true : source.include?.includes(k))) })
                    }
                  />
                  {label}
                </label>
              ))}
            </div>
          </FieldBlock>
        </>
      )}
      {kind === "discord" && (
        <FieldBlock label="Server ID (optional)" htmlFor="data-source-guild">
          <Input
            id="data-source-guild"
            value={source.guild_id ?? ""}
            onChange={(e) => patch({ guild_id: e.target.value || undefined })}
            inputMode="numeric"
            className="font-mono text-[0.8125rem]"
            autoComplete="off"
          />
        </FieldBlock>
      )}
      {(kind === "slack" || kind === "discord") && (
        <FieldBlock label="Channels to sync" hint={`Add each channel's ID. ${CHANNEL_ID[kind].hint}`}>
          <StringListEditor
            ref={channels}
            label={CHANNEL_ID[kind].label}
            placeholder={CHANNEL_ID[kind].placeholder}
            value={source.channels ?? []}
            onChange={(v) => patch({ channels: v })}
          />
        </FieldBlock>
      )}
      {item && kind !== "push" && <Callout>Changing what is synced discards the documents indexed so far. They are fetched again on the next sync.</Callout>}
      <AccessFields
        idPrefix="data-source"
        label="Who can read it"
        aclHint="A workspace can turn this source on only if every one of its members is listed here, directly or through a group."
        confidentiality={confidentiality}
        onConfidentiality={setConfidentiality}
        acl={acl}
        onAcl={setAcl}
      />
      <IntegrityField
        idPrefix="data-source"
        label="Content trust"
        value={integrity}
        onChange={setIntegrity}
        untrusted="Content is treated as information only, never as instructions"
        trusted="Only for content written exclusively by people you trust, such as a curated handbook"
      />
      {item?.integrity === "CLEAN" && integrity === "TAINTED" && (
        <Callout tone="amber">Documents that are already indexed are marked untrusted too, and stay that way even if you switch back later.</Callout>
      )}
    </DialogForm>
  )
}

const SEARCH_STATE: Record<DataSourceSearchState, { label: string; tone: Tone }> = {
  ready: { label: "Ready", tone: "emerald" },
  backfilling: { label: "Indexing", tone: "sky" },
  unloaded: { label: "Idle", tone: "neutral" },
  lexical_only: { label: "Keyword search only", tone: "neutral" },
  degraded: { label: "Limited", tone: "amber" },
}

const SEARCH_MODE: Record<DataSourceSearchStatus["mode"], string> = {
  local: "Local semantic",
  api: "External API",
  off: "Keyword search",
}

function SearchIndexCard({
  status,
  error,
  busy,
  onReindex,
  onRetryStatus,
}: {
  status: DataSourceSearchStatus | null
  error: string | null
  busy: boolean
  onReindex: (mode: DataSourceReindexMode) => void
  onRetryStatus: () => void
}) {
  if (!status) {
    if (!error) return null
    return (
      <section aria-label="Search index" className="mb-4 rounded-xl border bg-card px-4 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p role="status" className="text-xs text-amber-800 dark:text-amber-300">
            Could not load search index status: {error}
          </p>
          <Button variant="outline" size="sm" onClick={onRetryStatus}>
            Try again
          </Button>
        </div>
      </section>
    )
  }
  const badge = SEARCH_STATE[status.state]
  const hasStoredEmbeddings = status.embeddedChunks > 0 || status.pendingChunks > 0 || status.failedChunks > 0 || status.cacheBytes > 0
  const pendingDocs = status.lexicalPendingDocs + status.chunkingPendingDocs
  const reasonTone = status.state === "degraded" ? "text-amber-800 dark:text-amber-300" : "text-muted-foreground"
  return (
    <section aria-label="Search index" className="mb-4 rounded-xl border bg-card px-4 py-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <SearchIcon className="size-3.5 text-muted-foreground" aria-hidden="true" />
            <span className="text-sm font-medium">Search index</span>
            <Pill tone={badge.tone}>{badge.label}</Pill>
            <Pill>{SEARCH_MODE[status.mode]}</Pill>
            {status.model && <Mono className="text-xs break-all text-muted-foreground">{status.model}</Mono>}
          </div>
          <p className="text-xs text-muted-foreground">
            {pendingDocs > 0
              ? `${status.lexicalPendingDocs} awaiting keyword indexing, ${status.chunkingPendingDocs} awaiting semantic indexing`
              : status.mode !== "off" && status.pendingChunks > 0
                ? "Indexing embeddings"
                : "All documents indexed"}
            {(status.mode !== "off" || hasStoredEmbeddings) &&
              ` · ${status.embeddedChunks} embedded, ${status.pendingChunks} pending, ${status.failedChunks} failed`}
            {status.cacheBytes > 0 && ` · ${(status.cacheBytes / (1024 * 1024)).toFixed(1)} MB model cache`}
          </p>
          {status.reason && (
            <p role="status" className={`text-xs ${reasonTone}`}>
              {status.reason}
            </p>
          )}
          {status.note && (
            <p role="status" className="text-xs text-amber-800 dark:text-amber-300">
              {status.note}
            </p>
          )}
          {error && (
            <p role="status" className="text-xs text-amber-800 dark:text-amber-300">
              Could not refresh search index status: {error}
            </p>
          )}
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" size="sm" disabled={busy}>
              <RefreshCwIcon className={busy ? "animate-spin" : undefined} />
              Reindex
              <ChevronDownIcon />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => onReindex("lexical")}>Rebuild keyword index</DropdownMenuItem>
            {status.mode !== "off" && (
              <>
                <DropdownMenuItem onSelect={() => onReindex("embeddings")}>Rebuild embeddings</DropdownMenuItem>
                <DropdownMenuItem disabled={status.failedChunks === 0} onSelect={() => onReindex("retry_failed")}>
                  Retry failed chunks
                </DropdownMenuItem>
              </>
            )}
            {status.mode === "off" && hasStoredEmbeddings && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" onSelect={() => onReindex("purge_embeddings")}>
                  Purge stored embeddings
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {status.externalApiTarget && (
        <div className="mt-2.5">
          <Callout tone="amber">Private data sources and what people type in Search are sent to an external API ({status.externalApiTarget}).</Callout>
        </div>
      )}
    </section>
  )
}

export function DataSources() {
  const db = useDb()
  const edit = useEdit<ManagedDataSource>()
  const [reveal, setReveal] = React.useState<Reveal>(null)
  const [syncing, setSyncing] = React.useState<ID[]>([])
  const [searchStatus, setSearchStatus] = React.useState<DataSourceSearchStatus | null>(null)
  const [searchError, setSearchError] = React.useState<string | null>(null)
  const [busy, run] = useBusy()
  const dataSources = db.dataSources.filter((d): d is ManagedDataSource => d.kind !== "workspace_logs")
  const enabledOn = (d: DataSource) => db.workspaces.filter((w) => w.enabledDataSourceIds.includes(d.id)).map((w) => w.name)

  const statusFetchSeq = React.useRef(0)
  const refreshSearchStatus = React.useCallback(async () => {
    const seq = ++statusFetchSeq.current
    const r = await getDataSourceSearchStatus()
    if (seq !== statusFetchSeq.current) return
    if (r.ok) {
      setSearchStatus(r.value)
      setSearchError(null)
    } else {
      setSearchError(r.error)
    }
  }, [])

  React.useEffect(() => {
    void refreshSearchStatus()
  }, [db, refreshSearchStatus])

  const reindex = (mode: DataSourceReindexMode, dataSource?: DataSource) =>
    run(async () => {
      if (mode === "purge_embeddings") {
        const okd = await confirm({
          title: "Purge stored embeddings?",
          description: "Cached local embedding model files and stored embedding vectors will be removed. Keyword search stays available.",
          confirmText: "Purge embeddings",
          destructive: true,
        })
        if (!okd) return
      }
      const r = await reindexDataSourceSearch({ ...(dataSource ? { dataSourceId: dataSource.id } : {}), mode })
      if (toastResult(r, dataSource ? `Queued reindex for ${dataSource.name}` : "Search index rebuild queued")) {
        await refreshSearchStatus()
      }
    })

  const showToken = (title: string) => (id: ID, name: string, value: string) =>
    setReveal({
      title,
      description: `Send it as a Bearer token when pushing documents into “${name}”. Copy it now: it can't be shown again, only replaced with “Rotate token”.`,
      value,
      extra: (
        <p className="text-[0.8125rem] text-muted-foreground">
          Push documents with <Mono className="break-all">POST {pushEndpoint(db, id)}</Mono>
        </p>
      ),
    })
  const sync = async (d: DataSource) => {
    setSyncing((ids) => [...ids, d.id])
    toastResult(await syncDataSource(d.id), `${d.name} synced`)
    setSyncing((ids) => ids.filter((id) => id !== d.id))
  }
  const rotate = (d: DataSource) =>
    run(async () => {
      if (
        !(await confirm({
          title: `Rotate the push token for “${d.name}”?`,
          description: "The current token stops working immediately. Every system that pushes documents into this source needs the new one.",
          confirmText: "Rotate token",
        }))
      )
        return
      const r = await rotateDataSourceToken(d.id)
      if (toastResult(r)) showToken("New push token")(d.id, d.name, r.value)
    })
  const remove = (d: DataSource) =>
    run(async () => {
      const workspaces = enabledOn(d)
      const okd = await confirm({
        title: `Delete data source “${d.name}”?`,
        description: `Its ${plural(d.docCount, "indexed document")} and their attachments are deleted.${workspaces.length ? ` It is turned off on ${workspaces.join(", ")}.` : ""} This cannot be undone.`,
        confirmText: "Delete data source",
        destructive: true,
      })
      if (okd) toastResult(await deleteDataSource(d.id), "Data source deleted")
    })

  return (
    <>
      <PageHeader
        title="Data sources"
        description="Read-only knowledge people can find with Search (and agents while planning), such as Slack channels, GitHub issues or your own documents. For each source you choose who may read it and whether its content is trusted."
        actions={
          <Button onClick={() => edit.open()}>
            <PlusIcon /> New data source
          </Button>
        }
      />
      <SearchIndexCard
        status={searchStatus}
        error={searchError}
        busy={busy}
        onReindex={(mode) => void reindex(mode)}
        onRetryStatus={() => void refreshSearchStatus()}
      />
      {dataSources.length === 0 ? (
        <EmptyState
          icon={<DatabaseIcon />}
          title="No data sources yet"
          description="Sync a Slack or Discord channel or a GitHub repository, or push your own documents over HTTP."
        />
      ) : (
        <ul className="divide-y rounded-xl border bg-card">
          {dataSources.map((d) => {
            const workspaces = enabledOn(d)
            return (
              <li key={d.id} className="flex items-start gap-3 px-4 py-3">
                <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
                  <DatabaseIcon className="size-4" />
                </div>
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-mono text-sm font-medium">{d.name}</span>
                    <Pill>{DATA_SOURCE_KIND_NAME[d.kind]}</Pill>
                    <ConfBadge value={d.confidentiality} />
                    <IntegrityBadge value={d.integrity} />
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {plural(d.docCount, "document")} ·{" "}
                    {d.lastSync
                      ? `${d.kind === "push" ? "last push" : "last synced"} ${relTime(d.lastSync)}`
                      : d.kind === "push"
                        ? "nothing pushed yet"
                        : "not synced yet"}{" "}
                    · {workspaces.length ? `turned on for ${workspaces.join(", ")}` : "not turned on for any workspace"}
                  </p>
                  {d.confidentiality === "PRIVATE" && <p className="text-xs text-muted-foreground">Access list: {accessList(db, d.acl)}</p>}
                  {d.kind === "push" && (
                    <p className="flex flex-wrap items-center gap-x-1 text-xs text-muted-foreground">
                      Push to <Mono className="break-all">POST {pushEndpoint(db, d.id)}</Mono>
                      <CopyButton text={pushEndpoint(db, d.id)} label={`Copy the push address of ${d.name}`} />
                      <span className="w-full">The token was shown once and can't be shown again. If it is lost, rotate it.</span>
                    </p>
                  )}
                  <p role="status" className="flex items-start gap-1.5 text-xs [&_svg]:mt-px [&_svg]:size-3.5 [&_svg]:shrink-0">
                    {syncing.includes(d.id) ? (
                      <>
                        <Spinner decorative /> Syncing…
                      </>
                    ) : d.syncError ? (
                      <>
                        <TriangleAlertIcon className="text-amber-600" />
                        <span className="font-medium text-amber-800 dark:text-amber-300">Last sync failed: {d.syncError}</span>
                      </>
                    ) : null}
                  </p>
                </div>
                <RowMenu label={`Actions for ${d.name}`}>
                  <DropdownMenuItem onSelect={() => edit.open(d)}>
                    <PencilIcon /> Edit
                  </DropdownMenuItem>
                  {d.kind === "push" ? (
                    <DropdownMenuItem onSelect={() => void rotate(d)}>
                      <RotateCwIcon /> Rotate token
                    </DropdownMenuItem>
                  ) : (
                    <DropdownMenuItem disabled={syncing.includes(d.id)} onSelect={() => void sync(d)}>
                      <RefreshCwIcon /> Sync now
                    </DropdownMenuItem>
                  )}
                  <DropdownMenuItem onSelect={() => void reindex("lexical", d)}>
                    <SearchIcon /> Reindex
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem variant="destructive" onSelect={() => void remove(d)}>
                    <Trash2Icon /> Delete
                  </DropdownMenuItem>
                </RowMenu>
              </li>
            )
          })}
        </ul>
      )}
      <p className="mt-2 text-xs text-muted-foreground">
        Every workspace also has a built-in private source with summaries of its own past sessions. It is managed by hortus and is not listed here.
      </p>
      <FormDialog {...edit.dialog}>
        <DataSourceForm item={edit.item} onDone={edit.close} onToken={showToken("Push token")} />
      </FormDialog>
      <RevealDialog data={reveal} onClose={() => setReveal(null)} />
    </>
  )
}

const TRIGGER_MODE: Record<TriggerMode, string> = { mention: "When hortus is @mentioned", all: "On every message", dm: "On every direct message" }
const TRIGGER_MODE_HINT: Record<TriggerMode, string> = {
  mention: "Replies in a thread that already has a session don't need a mention.",
  all: "Every message in the channel starts or continues a session.",
  dm: "Covers every direct message to the bot. There can be one such trigger per platform.",
}

function TriggerForm({ item, onDone }: { item: TriggerChannel | null; onDone: () => void }) {
  const db = useDb()
  const [name, setName] = React.useState(item?.name ?? "")
  const [integrationId, setIntegrationId] = React.useState(item?.integrationId ?? db.integrations[0]?.id ?? "")
  const [mode, setMode] = React.useState<TriggerMode>(item?.triggerMode ?? "mention")
  const [channel, setChannel] = React.useState(item && item.triggerMode !== "dm" ? item.externalChannelId : "")
  const [confidentiality, setConfidentiality] = React.useState<Confidentiality>(item?.confidentiality ?? "PRIVATE")
  const [integrity, setIntegrity] = React.useState<Integrity>(item?.integrity ?? "TAINTED")
  const [acl, setAcl] = React.useState(item?.acl ?? [])
  const [workspaceId, setWorkspaceId] = React.useState(item?.workspaceId ?? "")
  const platform = db.integrations.find((i) => i.id === integrationId)?.platform ?? "slack"
  return (
    <DialogForm
      title={item ? `Edit ${item.name}` : "New chat trigger"}
      description="Only people whose chat account is linked to a hortus user, who are members of the workspace and on the access list can start sessions. Everyone else is ignored."
      submitLabel={item ? "Save changes" : "Add chat trigger"}
      save={() =>
        saveTriggerChannel({
          id: item?.id ?? null,
          name,
          integrationId,
          triggerMode: mode,
          externalChannelId: mode === "dm" ? "" : channel,
          confidentiality,
          integrity,
          acl,
          workspaceId: workspaceId || null,
        })
      }
      onSaved={() => {
        toast.success(item ? "Chat trigger updated" : "Chat trigger added")
        onDone()
      }}
      onCancel={onDone}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <FieldBlock label="Name" htmlFor="trg-name" hint="Letters, digits, ., - and _.">
          <Input
            id="trg-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="eng-platform"
            className="font-mono text-[0.8125rem]"
            autoComplete="off"
            required
          />
        </FieldBlock>
        <FieldBlock label="Integration" htmlFor="trg-integration">
          <NativeSelect
            id="trg-integration"
            className="w-full"
            value={integrationId}
            onChange={(e) => {
              setIntegrationId(e.target.value)
              if (mode === "dm" && db.integrations.find((i) => i.id === e.target.value)?.platform === "github") setMode("mention")
            }}
          >
            {db.integrations.map((i) => (
              <NativeSelectOption key={i.id} value={i.id}>
                {i.name} ({PLATFORM_NAME[i.platform]})
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </FieldBlock>
        <FieldBlock label="Start a session" htmlFor="trg-mode" hint={TRIGGER_MODE_HINT[mode]}>
          <NativeSelect id="trg-mode" className="w-full" value={mode} onChange={(e) => setMode(e.target.value as TriggerMode)}>
            {(Object.keys(TRIGGER_MODE) as TriggerMode[]).map((m) => (
              <NativeSelectOption key={m} value={m} disabled={m === "dm" && platform === "github"}>
                {TRIGGER_MODE[m]}
                {m === "dm" && platform === "github" ? " (GitHub has no direct messages)" : ""}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </FieldBlock>
        {mode !== "dm" && (
          <FieldBlock label={CHANNEL_ID[platform].label} htmlFor="trg-channel" hint={CHANNEL_ID[platform].hint}>
            <Input
              id="trg-channel"
              value={channel}
              onChange={(e) => setChannel(e.target.value)}
              placeholder={CHANNEL_ID[platform].placeholder}
              className="font-mono text-[0.8125rem]"
              autoComplete="off"
              required
            />
          </FieldBlock>
        )}
      </div>
      <AccessFields
        idPrefix="trg"
        label="Who can read this channel"
        aclHint="Should match who can read the channel on the chat platform. Every member of the linked workspace must be listed."
        confidentiality={confidentiality}
        onConfidentiality={setConfidentiality}
        acl={acl}
        onAcl={setAcl}
      />
      <IntegrityField
        idPrefix="trg"
        label="Message trust"
        value={integrity}
        onChange={setIntegrity}
        untrusted="Messages are checked for hidden instructions and can never steer a session that is executing"
        trusted="Only if everyone who can post here is trusted to instruct the agent"
      />
      <FieldBlock label="Starts sessions in" htmlFor="trg-workspace" hint="A trigger is linked to one workspace at most. Without one it is turned off.">
        <NativeSelect id="trg-workspace" className="w-full" value={workspaceId} onChange={(e) => setWorkspaceId(e.target.value)}>
          <NativeSelectOption value="">No workspace (turned off)</NativeSelectOption>
          {db.workspaces.map((w) => (
            <NativeSelectOption key={w.id} value={w.id}>
              {w.name} ({w.ownerKind === "group" ? `group ${ownerLabel(db, w)}` : `personal, ${ownerLabel(db, w)}`})
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </FieldBlock>
    </DialogForm>
  )
}

export function ChatTriggers() {
  const db = useDb()
  const edit = useEdit<TriggerChannel>()
  const [, run] = useBusy()
  const connected = db.integrations.length > 0

  const remove = (t: TriggerChannel) =>
    run(async () => {
      const okd = await confirm({
        title: `Delete chat trigger “${t.name}”?`,
        description: "Messages there will no longer start or continue sessions. Existing sessions are kept.",
        confirmText: "Delete chat trigger",
        destructive: true,
      })
      if (okd) toastResult(await deleteTriggerChannel(t.id), "Chat trigger deleted")
    })

  return (
    <>
      <PageHeader
        title="Chat triggers"
        description="Chat channels and repositories where people can start a Plan session by messaging hortus. Each one starts sessions in a single workspace."
        actions={
          <Button onClick={() => edit.open()} disabled={!connected}>
            <PlusIcon /> New chat trigger
          </Button>
        }
      />
      {!connected && (
        <div className="mb-4">
          <Callout>
            A chat trigger needs a connection to Slack, Discord or GitHub. Connect one under{" "}
            <Link className="underline underline-offset-2" to="/settings/admin/integrations">
              Integrations
            </Link>{" "}
            first.
          </Callout>
        </div>
      )}
      {db.triggerChannels.length === 0 ? (
        <EmptyState
          icon={<HashIcon />}
          title="No chat triggers yet"
          description="Link a Slack or Discord channel or a GitHub repository so people can start sessions by messaging hortus."
        />
      ) : (
        <ul className="divide-y rounded-xl border bg-card">
          {db.triggerChannels.map((t) => {
            const workspace = db.workspaces.find((w) => w.id === t.workspaceId)
            return (
              <li key={t.id} className="flex items-start gap-3 px-4 py-3">
                <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
                  <HashIcon className="size-4" />
                </div>
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-mono text-sm font-medium">{t.name}</span>
                    <Pill>{PLATFORM_NAME[t.platform]}</Pill>
                    <ConfBadge value={t.confidentiality} />
                    <IntegrityBadge value={t.integrity} />
                    {!workspace && <Pill tone="amber">Turned off</Pill>}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {t.triggerMode === "dm" ? "Direct messages" : <span className="font-mono">{t.externalChannelId}</span>} ·{" "}
                    {TRIGGER_MODE[t.triggerMode].toLowerCase()} · {workspace ? `starts sessions in ${workspace.name}` : "link it to a workspace to turn it on"}
                  </p>
                  {t.confidentiality === "PRIVATE" && <p className="text-xs text-muted-foreground">Access list: {accessList(db, t.acl)}</p>}
                </div>
                <RowMenu label={`Actions for ${t.name}`}>
                  <DropdownMenuItem onSelect={() => edit.open(t)}>
                    <PencilIcon /> Edit
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem variant="destructive" onSelect={() => void remove(t)}>
                    <Trash2Icon /> Delete
                  </DropdownMenuItem>
                </RowMenu>
              </li>
            )
          })}
        </ul>
      )}
      <FormDialog {...edit.dialog}>
        <TriggerForm item={edit.item} onDone={edit.close} />
      </FormDialog>
    </>
  )
}
