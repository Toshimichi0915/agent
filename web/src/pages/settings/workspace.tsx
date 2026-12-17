import { cn } from "cn"
import { DatabaseIcon, KeyRoundIcon, PlugIcon, ShieldCheckIcon, Trash2Icon, UserIcon } from "lucide-react"
import * as React from "react"
import { Link, useNavigate } from "react-router"

import { LLM_ROLE_DESCRIPTIONS, LLM_ROLE_LABELS, LLM_ROLES } from "@shared/llm"
import { ChannelsManager } from "@/components/channels"
import { RadioCards } from "@/components/editors"
import { CredentialsManager, McpManager } from "@/components/resources"
import { ServiceSandboxPanel } from "@/components/service-sandbox"
import { safetyReasonList } from "@/components/sessions"
import {
  Callout,
  CommitInput,
  ConfBadge,
  DATA_SOURCE_KIND_NAME,
  EmptyState,
  IntegrityBadge,
  KindBadge,
  Mono,
  NeedsSetup,
  PageHeader,
  Pill,
  RolePill,
  Row,
  Rows,
  ScopeBadge,
  Section,
  toastResult,
} from "@/components/shared"
import { WorkspaceInstructionsSettings } from "@/components/skills"
import { HomesList, ShellsList } from "@/components/ssh"
import { Button } from "@/components/ui/button"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { Switch } from "@/components/ui/switch"
import { WebSandboxPanel, WebSitesList } from "@/components/web"
import { useBusy } from "@/hooks/use-busy"
import { setResourceEnabled, setWorkspaceModelPreset, updateWorkspace } from "@/lib/actions"
import { duration, fullTime, plural, relTime, resetTime, usd } from "@/lib/format"
import { activeAdmins, isMember, isSysAdmin, isWorkspaceAdmin, ownerLabel, scopeOk, whyIneligible, workspaceMembers } from "@/lib/perms"
import { defaultPreset, workspacePreset } from "@/lib/presets"
import { credentialServices, enabledServices, lostData, servicesOn } from "@/lib/services"
import { confirm, useDb, useMe } from "@/lib/store"
import type { ModelPreset, ModelSettings, ResourceKind, Scope, Workspace } from "@/lib/types"
import { credentialSites, hostingOn } from "@/lib/web"
import { ServicesOffNote, ServicesTabs } from "@/pages/services"
import { HostingOffNote } from "@/pages/web"
import { confirmDeleteWorkspace } from "./account"

const ADMIN_ONLY = "Only Workspace Admins can change this."
const SYS_ONLY = "Set by a System Admin."

function ReadOnlyNote({ admin, note }: { admin: boolean; note?: string }) {
  if (admin) return null
  return (
    <div className="mb-5">
      <Callout>{note ?? "You can view these settings. Only a Workspace Admin can change them."}</Callout>
    </div>
  )
}

function General({ w, admin }: { w: Workspace; admin: boolean }) {
  const db = useDb()
  return (
    <>
      <PageHeader title="General" description={`Settings for the workspace “${w.name}”.`} />
      <ReadOnlyNote admin={admin} />
      <NeedsSetup
        workspace={w}
        action={
          <Button asChild size="sm" variant="outline">
            <Link to={`/settings/workspace/${w.id}/resources`}>Review</Link>
          </Button>
        }
      />
      <Section>
        <Rows>
          <Row label="Name" htmlFor="ws-name" description={admin ? "Shown in the sidebar and in notifications." : ADMIN_ONLY}>
            <CommitInput id="ws-name" value={w.name} disabled={!admin} onCommit={(v) => updateWorkspace(w.id, { name: v })} />
          </Row>
          <Row
            label="Owner"
            description={
              w.ownerKind === "group"
                ? "Everyone in this group is a member. Group admins are Workspace Admins."
                : "A personal workspace. Only its owner can use it."
            }
          >
            <Pill icon={w.ownerKind === "group" ? undefined : <UserIcon />}>
              {w.ownerKind === "group" ? `Group · ${ownerLabel(db, w)}` : ownerLabel(db, w)}
            </Pill>
          </Row>
          <Row label="Workspace ID" description="Used by the CLI and API.">
            <Mono>{w.id}</Mono>
          </Row>
          <Row label="Created">
            <span className="text-sm text-muted-foreground" title={fullTime(w.created)}>
              {relTime(w.created)}
            </span>
          </Row>
        </Rows>
      </Section>
    </>
  )
}

const FOLLOW_DEFAULT = "__default"

function PresetSummary({ preset }: { preset: ModelPreset }) {
  const agent = preset.models.agent
  if (!agent) return <span className="mt-0.5 block text-xs text-muted-foreground">Agent: not configured</span>
  const price = agent.usdPerMtok
  return (
    <span className="mt-0.5 block text-xs text-muted-foreground">
      Agent: <span className="font-mono break-all">{`${agent.provider} / ${agent.model}`}</span>
      {price && <span className="whitespace-nowrap">{` · $${price.input} / $${price.output} per 1M tokens`}</span>}
    </span>
  )
}

const modelLine = (m: ModelSettings | null) =>
  m ? `${m.provider} / ${m.model}${m.reasoning === false ? " · reasoning off" : m.effort ? ` · reasoning ${m.effort}` : ""}` : "Not configured"

function Models({ w, admin, sys }: { w: Workspace; admin: boolean; sys: boolean }) {
  const db = useDb()
  const [busy, run] = useBusy()
  const canEdit = admin || sys
  const fallback = defaultPreset(db)
  const active = workspacePreset(db, w)
  const pinned = db.modelPresets.find((p) => p.id === w.modelPresetId)
  const value = pinned ? pinned.id : FOLLOW_DEFAULT
  const why = (p: ModelPreset) => {
    if (p.id === pinned?.id) return null
    if (p.needsSetup) return "Some of its models need setup by a System Admin before it can be used."
    if (p.systemAdminsOnly && !sys)
      return p.id === fallback.id
        ? "Only a System Admin can choose this preset by name. You can still use it through the default."
        : "Only a System Admin can choose this preset."
    return null
  }
  const options = [
    {
      value: FOLLOW_DEFAULT,
      label: `Use the default (now “${fallback.name}”)`,
      description: "Switches along when a System Admin changes the default.",
      preset: fallback,
      why: null,
    },
    ...db.modelPresets.map((p) => ({ value: p.id, label: p.name, description: p.description, preset: p, why: why(p) })),
  ]
  const choose = (v: string) =>
    run(async () => {
      const next = v === FOLLOW_DEFAULT ? null : v
      const keepsModels = next === null && pinned?.id === fallback.id
      if (!sys && pinned?.systemAdminsOnly && next !== pinned.id && !keepsModels) {
        const okd = await confirm({
          title: `Switch away from “${pinned.name}”?`,
          description: `Only a System Admin can choose “${pinned.name}”, so you won't be able to switch back yourself.`,
          confirmText: "Switch preset",
        })
        if (!okd) return
      }
      const name = next ? db.modelPresets.find((p) => p.id === next)?.name : fallback.name
      toastResult(await setWorkspaceModelPreset(w.id, next), next ? `This workspace now uses “${name}”` : `This workspace now uses the default (“${name}”)`)
    })
  return (
    <>
      <PageHeader title="AI models" description="Choose which set of AI models this workspace's sessions and scheduled runs use." />
      <ReadOnlyNote admin={canEdit} />
      <Section
        title="Model preset"
        description={
          sys ? (
            <>
              Presets are managed under{" "}
              <Link to="/settings/admin/providers" className="underline underline-offset-2">
                Admin → AI &amp; models
              </Link>
              . “Use the default” follows whichever preset is the default; a preset chosen by name stays even when the default changes. A change applies to new
              requests right away, including in sessions already running.
            </>
          ) : (
            "System Admins manage the presets. “Use the default” follows whichever preset is the default; a preset chosen by name stays even when the default changes. A change applies to new requests right away, including in sessions already running."
          )
        }
      >
        <RadioGroup
          value={value}
          disabled={!canEdit}
          aria-disabled={busy || undefined}
          onValueChange={(v) => void choose(v)}
          className="grid gap-2"
          aria-label="Model preset"
        >
          {options.map((o) => (
            <div
              key={o.value}
              onClick={(e) => {
                if (canEdit && !o.why && o.value !== value && !(e.target as HTMLElement).closest("button, label")) void choose(o.value)
              }}
              className={cn(
                "flex items-start gap-2.5 rounded-lg border bg-card p-3 text-sm has-data-[state=checked]:border-foreground/40 has-data-[state=checked]:bg-muted/50",
                canEdit && !o.why && "cursor-pointer",
              )}
            >
              <RadioGroupItem id={`mp-${o.value}`} value={o.value} disabled={!!o.why} aria-describedby={`mp-${o.value}-desc`} className="mt-0.5" />
              <div className="min-w-0">
                <label htmlFor={`mp-${o.value}`} className={cn("cursor-pointer font-medium break-all", o.why && "cursor-not-allowed opacity-70")}>
                  {o.label}
                </label>
                <div id={`mp-${o.value}-desc`}>
                  {o.description && <span className="block text-xs [overflow-wrap:anywhere] text-muted-foreground">{o.description}</span>}
                  <PresetSummary preset={o.preset} />
                  {o.why && <span className="mt-1 block text-xs text-muted-foreground">{o.why}</span>}
                </div>
              </div>
            </div>
          ))}
        </RadioGroup>
      </Section>
      <Section title="Models in use" description={`From the “${active.name}” preset${pinned ? "" : ", the default"}.`}>
        <Rows>
          {LLM_ROLES.map((role) => (
            <Row key={role} label={LLM_ROLE_LABELS[role]} description={LLM_ROLE_DESCRIPTIONS[role]}>
              <span className="font-mono text-xs break-all text-muted-foreground">{modelLine(active.models[role])}</span>
            </Row>
          ))}
        </Rows>
      </Section>
    </>
  )
}

function ToggleRow({
  icon,
  name,
  badges,
  description,
  meta,
  checked,
  disabled,
  busy,
  why,
  onChange,
}: {
  icon: React.ReactNode
  name: string
  badges: React.ReactNode
  description: string
  meta: React.ReactNode
  checked: boolean
  disabled: boolean
  busy: boolean
  why: string | null
  onChange?: (v: boolean) => void
}) {
  return (
    <li className="flex items-start gap-3 px-4 py-3">
      <div className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground [&_svg]:size-4">{icon}</div>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="font-mono text-sm font-medium">{name}</span>
          {badges}
        </div>
        {description && <p className="mt-0.5 text-sm text-muted-foreground">{description}</p>}
        <p className="mt-0.5 text-xs text-muted-foreground">{meta}</p>
        {why && (
          <p className={cn("mt-1 text-xs", checked ? "font-medium text-amber-800 dark:text-amber-300" : "text-muted-foreground")}>
            {checked ? `Needs setup: ${why}. Turn it off to fix the workspace.` : `Can't be enabled: ${why}.`}
          </p>
        )}
      </div>
      <Switch
        className="mt-1"
        checked={checked}
        disabled={disabled}
        aria-disabled={busy || undefined}
        onCheckedChange={onChange}
        aria-label={`Use ${name} on this workspace`}
      />
    </li>
  )
}

function Resources({ w, admin }: { w: Workspace; admin: boolean }) {
  const db = useDb()
  const [busy, run] = useBusy()
  const creds = db.credentials.filter((c) => scopeOk(w, c.scope) || w.enabledCredentialIds.includes(c.id))
  const mcp = db.mcpServers.filter((m) => scopeOk(w, m.scope) || w.enabledMcpServerIds.includes(m.id))
  const dataSources = db.dataSources.filter((d) => d.ownerWorkspaceId === null)
  const logs = db.dataSources.find((d) => d.ownerWorkspaceId === w.id)
  const toggle = (kind: ResourceKind, id: string, name: string) => (v: boolean) =>
    void run(async () => {
      const apps = kind === "credential" && !v ? credentialSites(db, w.id, id) : []
      const services = kind === "credential" && !v ? credentialServices(db, w.id, id) : []
      const schedules = v
        ? []
        : db.schedules.filter(
            (s) =>
              s.workspaceId === w.id &&
              s.enabled &&
              (kind === "credential"
                ? s.credentialIds.includes(id) || s.checkCredentialIds.includes(id)
                : kind === "mcp_server"
                  ? s.mcpServerIds.includes(id)
                  : s.checkDataSourceId === id),
          )
      const uses = (count: number, what: string, names: string[]) =>
        `${plural(count, what)} use${count === 1 ? "s" : ""} it and will be turned off: ${names.join(", ")}.`
      if (
        (apps.length || services.length || schedules.length) &&
        !(await confirm({
          title: `Turn off ${name}?`,
          description: [
            apps.length &&
              `${uses(
                apps.length,
                "web app",
                apps.map((s) => s.name),
              )} The other web apps in this workspace restart.`,
            services.length &&
              `${uses(
                services.length,
                "service",
                services.map((s) => s.name),
              )} Volumes are kept, and the other services in this workspace restart.${lostData(enabledServices(db, w.id))}`,
            schedules.length &&
              `${uses(
                schedules.length,
                "schedule",
                schedules.map((s) => `“${s.name}”`),
              )} Turn them back on after fixing them.`,
          ]
            .filter(Boolean)
            .join(" "),
          confirmText: "Turn off",
          destructive: true,
        }))
      )
        return
      toastResult(await setResourceEnabled(w.id, kind, id, v), `${name} turned ${v ? "on" : "off"}`)
    })
  return (
    <>
      <PageHeader
        title="Data & access"
        description="Choose which data sources, credentials and connectors sessions in this workspace may use. Only items every member is allowed to use can be enabled."
      />
      <ReadOnlyNote admin={admin} />
      <NeedsSetup workspace={w}>
        <p className="mt-2">
          {admin
            ? "Turn off the items marked “Needs setup” below, or ask a System Admin to fix their access lists. Chat triggers can only be changed by a System Admin."
            : "Ask a Workspace Admin to resolve this."}
        </p>
      </NeedsSetup>

      <Section title="Data sources" description="Read-only knowledge the agent can search while planning. Data sources are created by a System Admin.">
        <ul className="divide-y rounded-xl border bg-card">
          {logs && (
            <ToggleRow
              icon={<DatabaseIcon />}
              name={DATA_SOURCE_KIND_NAME[logs.kind]}
              badges={
                <>
                  <ConfBadge value={logs.confidentiality} />
                  <IntegrityBadge value={logs.integrity} />
                </>
              }
              description="Summaries of earlier sessions in this workspace, readable only by its members."
              meta={`${plural(logs.docCount, "document")} · built in and always on, so it can't be turned off`}
              checked
              disabled
              busy={false}
              why={null}
            />
          )}
          {dataSources.map((d) => {
            const on = w.enabledDataSourceIds.includes(d.id)
            const why = whyIneligible(db, w, d)
            return (
              <ToggleRow
                key={d.id}
                icon={<DatabaseIcon />}
                name={d.name}
                badges={
                  <>
                    <Pill>{DATA_SOURCE_KIND_NAME[d.kind]}</Pill>
                    <ConfBadge value={d.confidentiality} />
                    <IntegrityBadge value={d.integrity} />
                  </>
                }
                description=""
                meta={`${plural(d.docCount, "document")} · ${d.lastSync ? `updated ${relTime(d.lastSync)}` : "nothing indexed yet"}`}
                checked={on}
                disabled={!admin || (!on && !!why)}
                busy={busy}
                why={why}
                onChange={toggle("data_source", d.id, d.name)}
              />
            )
          })}
        </ul>
        {dataSources.length === 0 && <p className="mt-2 text-xs text-muted-foreground">No other data sources exist yet.</p>}
      </Section>

      <Section
        title="Credentials"
        description="Enabled credentials can be requested by the agent or added by you. A session never gets one without a person approving it."
        actions={
          <Button asChild variant="outline" size="sm">
            <Link to={w.ownerKind === "group" ? `/settings/workspace/${w.id}/shared` : "/settings/credentials"}>Manage credentials</Link>
          </Button>
        }
      >
        {creds.length === 0 ? (
          <EmptyState
            icon={<KeyRoundIcon />}
            title="No credentials available"
            description={
              w.ownerKind === "group"
                ? "Create a shared credential for this group, or ask a System Admin for a global one."
                : "Create a personal credential first."
            }
          />
        ) : (
          <ul className="divide-y rounded-xl border bg-card">
            {creds.map((c) => {
              const on = w.enabledCredentialIds.includes(c.id)
              const why = whyIneligible(db, w, c)
              return (
                <ToggleRow
                  key={c.id}
                  icon={<KeyRoundIcon />}
                  name={c.name}
                  badges={
                    <>
                      <KindBadge kind={c.kind} />
                      <ScopeBadge scope={c.scope} />
                    </>
                  }
                  description={c.description}
                  meta={c.kind === "env" ? c.env.map((e) => e.key).join(", ") : c.targetDomains.join(", ")}
                  checked={on}
                  disabled={!admin || (!on && !!why)}
                  busy={busy}
                  why={why}
                  onChange={toggle("credential", c.id, c.name)}
                />
              )
            })}
          </ul>
        )}
      </Section>

      <Section
        title="Connectors"
        description="Extra tools from other services. Their secrets never reach the agent."
        actions={
          <Button asChild variant="outline" size="sm">
            <Link to={w.ownerKind === "group" ? `/settings/workspace/${w.id}/shared` : "/settings/mcp"}>Manage connectors</Link>
          </Button>
        }
      >
        {mcp.length === 0 ? (
          <EmptyState icon={<PlugIcon />} title="No connectors available" />
        ) : (
          <ul className="divide-y rounded-xl border bg-card">
            {mcp.map((m) => {
              const on = w.enabledMcpServerIds.includes(m.id)
              const why = whyIneligible(db, w, m)
              return (
                <ToggleRow
                  key={m.id}
                  icon={<PlugIcon />}
                  name={m.name}
                  badges={
                    <>
                      <ScopeBadge scope={m.scope} />
                      <IntegrityBadge value={m.integrity} />
                    </>
                  }
                  description={m.description}
                  meta={<span className="font-mono">{m.url}</span>}
                  checked={on}
                  disabled={!admin || (!on && !!why)}
                  busy={busy}
                  why={why}
                  onChange={toggle("mcp_server", m.id, m.name)}
                />
              )
            })}
          </ul>
        )}
      </Section>
    </>
  )
}

function Shared({ w, admin }: { w: Workspace; admin: boolean }) {
  const db = useDb()
  const scope: Scope = `group:${w.ownerId}`
  return (
    <>
      <PageHeader
        title="Group credentials & connectors"
        description={`Credentials and connectors owned by the group “${ownerLabel(db, w)}”. They can be enabled on any workspace this group owns, and are always private to the group.`}
      />
      <ReadOnlyNote admin={admin} />
      <CredentialsManager
        filter={(c) => c.scope === scope}
        defaultScope={scope}
        workspaceId={w.id}
        title="Group credentials"
        description="After creating one, enable it under Data & access."
      />
      <McpManager
        filter={(m) => m.scope === scope}
        defaultScope={scope}
        title="Group connectors"
        description="After adding one, enable it under Data & access."
      />
    </>
  )
}

function Safety({ w, admin }: { w: Workspace; admin: boolean }) {
  const [busy, run] = useBusy()
  const alwaysOn = w.safetyReasons.length > 0
  return (
    <>
      <PageHeader title="Safety & approvals" description="Control who can approve the agent's requests and when its actions get an automatic safety check." />
      <ReadOnlyNote admin={admin} />
      <Section
        title="Who can approve"
        description="Applies to plans, access requests, going back to Plan and safety pauses. Schedules always need a Workspace Admin."
      >
        <RadioCards
          idPrefix="ap"
          aria-label="Approval policy"
          value={w.approvalPolicy}
          disabled={!admin}
          aria-disabled={busy || undefined}
          onChange={(v) => void run(async () => toastResult(await updateWorkspace(w.id, { approvalPolicy: v }), "Approval policy updated"))}
          options={[
            [
              "actor_or_admin",
              "The person driving the session, or a Workspace Admin",
              "Recommended. The member who last sent a message decides, with admins as backup.",
            ],
            ["any_member", "Any workspace member", "Faster for small teams that trust each other equally."],
          ]}
        />
      </Section>
      <Section
        title="Automatic safety checks"
        description="A second AI model checks the agent's actions before they run, to catch attempts to misuse its access or leak private or internal information: in Execution, commands, browsing, connector and web requests; in Plan, web searches and visits to addresses that didn't come from a person or from public content. This turns on automatically whenever a session has credentials, connectors or private data, or the workspace can reach internal network addresses."
      >
        <Rows>
          <Row
            label="Always check every session"
            htmlFor="always-check"
            description="Keep safety checks on in Plan and Execution from the first message, even when a session has nothing sensitive. Each checked action takes slightly longer."
          >
            <Switch
              id="always-check"
              checked={w.alwaysEnableSafetyChecks}
              disabled={!admin}
              aria-disabled={busy || undefined}
              onCheckedChange={(v) =>
                void run(async () =>
                  toastResult(
                    await updateWorkspace(w.id, { alwaysEnableSafetyChecks: v }),
                    v ? "Safety checks now run on every session" : "Safety checks now run only when needed",
                  ),
                )
              }
            />
          </Row>
          <Row
            label="Current behaviour"
            description={
              alwaysOn
                ? `Safety checks are switched on for the whole workspace, because ${safetyReasonList(w.safetyReasons)}.`
                : "Sessions with credentials, connectors or private data are checked."
            }
          >
            <Pill tone={alwaysOn ? "emerald" : "neutral"} icon={<ShieldCheckIcon />}>
              {alwaysOn ? "Always on" : "On when needed"}
            </Pill>
          </Row>
        </Rows>
      </Section>
    </>
  )
}

function Budgets({ w, admin, sys }: { w: Workspace; admin: boolean; sys: boolean }) {
  const db = useDb()
  return (
    <>
      <PageHeader title="Budgets & limits" description={`Spending caps for this workspace. Budgets reset every day at ${resetTime()}.`} />
      <ReadOnlyNote
        admin={admin}
        note={sys ? "As a System Admin you can change the daily ceiling here. The other settings belong to this workspace's admins." : undefined}
      />
      <Section title="Per day">
        <Rows>
          <Row
            label="Daily budget"
            htmlFor="b-daily"
            description={`When it's used up, agents stop and wait until the reset. ${admin ? `Can be anything up to the ceiling of ${usd(w.maxDailyUsd)}.` : ADMIN_ONLY}`}
          >
            <CommitInput
              id="b-daily"
              type="number"
              prefix="$"
              suffix="/ day"
              value={w.dailyUsd}
              disabled={!admin}
              onCommit={(v) => updateWorkspace(w.id, { dailyUsd: Number(v) })}
            />
          </Row>
          <Row
            label="Daily ceiling"
            htmlFor="b-max"
            description={sys ? "The most a Workspace Admin may set as the daily budget. Lowering it also lowers the budget." : SYS_ONLY}
          >
            <CommitInput
              id="b-max"
              type="number"
              prefix="$"
              suffix="/ day"
              value={w.maxDailyUsd}
              disabled={!sys}
              onCommit={(v) => updateWorkspace(w.id, { maxDailyUsd: Number(v) })}
            />
          </Row>
        </Rows>
      </Section>
      <Section title="Defaults for new sessions" description="Each session can still be extended later, within the remaining daily budget.">
        <Rows>
          <Row
            label="Budget per session"
            htmlFor="b-sess"
            description={`Leave empty to use the system default (${usd(db.limits.defaultSessionUsd)}). Can't exceed the daily budget.`}
          >
            <CommitInput
              id="b-sess"
              type="number"
              prefix="$"
              allowEmpty
              placeholder={String(db.limits.defaultSessionUsd)}
              value={w.defaultSessionUsd}
              disabled={!admin}
              onCommit={(v) => updateWorkspace(w.id, { defaultSessionUsd: v === "" ? null : Number(v) })}
            />
          </Row>
        </Rows>
      </Section>
      <Section
        title="Time limits"
        description="How long the agent may keep working each time it starts, after a message or an approval, before it stops and waits. These apply right away to every session without a time limit of its own, including work in progress, so a lower limit stops an agent that has already worked longer. Scheduled runs use the limit set on their schedule."
      >
        <Rows>
          <Row
            label="Plan mode time limit"
            htmlFor="b-plan-time"
            description={`Leave empty to use the system default (${duration(db.limits.defaultPlanTimeLimitMin)}).`}
          >
            <CommitInput
              id="b-plan-time"
              type="number"
              allowEmpty
              suffix="min"
              placeholder={String(db.limits.defaultPlanTimeLimitMin)}
              value={w.defaultPlanTimeLimitMin}
              disabled={!admin}
              onCommit={(v) => updateWorkspace(w.id, { defaultPlanTimeLimitMin: v === "" ? null : Number(v) })}
            />
          </Row>
          <Row
            label="Execution mode time limit"
            htmlFor="b-exec-time"
            description={`Leave empty to use the system default (${duration(db.limits.defaultExecutionTimeLimitMin)}).`}
          >
            <CommitInput
              id="b-exec-time"
              type="number"
              allowEmpty
              suffix="min"
              placeholder={String(db.limits.defaultExecutionTimeLimitMin)}
              value={w.defaultExecutionTimeLimitMin}
              disabled={!admin}
              onCommit={(v) => updateWorkspace(w.id, { defaultExecutionTimeLimitMin: v === "" ? null : Number(v) })}
            />
          </Row>
        </Rows>
      </Section>
    </>
  )
}

function SshAccess({ w, admin, sys }: { w: Workspace; admin: boolean; sys: boolean }) {
  const db = useDb()
  const me = useMe()
  const [busy, run] = useBusy()
  const member = isMember(db, me, w)
  const connected = db.shells.filter((s) => s.workspaceId === w.id && s.state !== "idle").length
  const noRanges = w.egressAllowCidrs.length === 0 && !db.admin?.network.egressAllowCidrs.length
  const setEnabled = (on: boolean) =>
    run(async () => {
      const confirmed =
        on ||
        (await confirm({
          title: "Turn off SSH for this workspace?",
          description: connected
            ? `${plural(connected, "SSH sandbox is", "SSH sandboxes are")} in use right now. Everyone connected is disconnected immediately, and programs running in their sandboxes are stopped. Home folders are kept.`
            : "Members can no longer connect with SSH, SFTP or a code editor. Anyone connected is disconnected immediately. Home folders are kept.",
          confirmText: "Turn off SSH",
          destructive: true,
        }))
      if (confirmed) toastResult(await updateWorkspace(w.id, { sshEnabled: on }), on ? "SSH turned on" : "SSH turned off")
    })
  const setInternal = (on: boolean) =>
    run(
      async () =>
        void toastResult(
          await updateWorkspace(w.id, { sshAllowInternalEgress: on }),
          on ? "SSH sandboxes can now reach internal networks" : "SSH sandboxes now reach the public internet only",
        ),
    )
  return (
    <>
      <PageHeader
        title="SSH access"
        description="Members can open this workspace in their own terminal, code editor or file-transfer app. Each person gets a private sandbox with the workspace's files, but none of its credentials, connectors or data sources."
        actions={
          member ? (
            <Button asChild variant="outline">
              <Link to={`/w/${w.id}/ssh`}>How to connect</Link>
            </Button>
          ) : undefined
        }
      />
      {!db.ssh && (
        <div className="mb-5">
          <Callout tone="amber">
            SSH is turned off for the whole hortus server, so these settings have no effect until a System Admin turns it on in hortusd.json.
          </Callout>
        </div>
      )}
      <Section>
        <Rows>
          <Row label="Allow SSH & SFTP" htmlFor="ssh-on" description={admin ? "Turning this off disconnects everyone immediately." : ADMIN_ONLY}>
            <Switch id="ssh-on" checked={w.sshEnabled} disabled={!admin || busy} onCheckedChange={(v) => void setEnabled(v)} />
          </Row>
          <Row
            label="Reach internal networks over SSH"
            htmlFor="ssh-internal"
            description={`${sys ? "" : `${SYS_ONLY} `}When off, SSH sandboxes reach the public internet only. When on, they can also reach the internal networks this workspace is allowed to reach, such as a private Git server. Nothing typed over SSH gets automatic safety checks, so leave this off unless it's needed.${sys && noRanges ? " No internal networks are allowed for this workspace yet, so this has no effect for now." : ""}`}
          >
            <Switch id="ssh-internal" checked={w.sshAllowInternalEgress} disabled={!sys || busy} onCheckedChange={(v) => void setInternal(v)} />
          </Row>
        </Rows>
      </Section>
      <Section
        title="SSH sandboxes"
        description={
          admin || sys
            ? `Everyone's SSH sandboxes on this workspace. Each stops by itself ${plural(db.limits.sshIdleMin, "minute")} after its last connection closes.`
            : "Your SSH sandbox on this workspace. Workspace Admins can see everyone's."
        }
      >
        <ShellsList workspaceId={w.id} emptyText="No SSH sandboxes are running on this workspace." />
      </Section>
      {member && (
        <Section
          title="Home folders"
          description={`${admin ? "Each member's" : "Your"} private home folder (~) on this workspace. It counts toward the disk quota. Resetting deletes it, for example to free up space or start over.`}
        >
          <HomesList w={w} />
        </Section>
      )}
    </>
  )
}

function WebApps({ w, sys }: { w: Workspace; sys: boolean }) {
  const db = useDb()
  const me = useMe()
  const [busy, run] = useBusy()
  const member = isMember(db, me, w)
  const hosting = hostingOn(db)
  const noRanges = w.egressAllowCidrs.length === 0 && !db.admin?.network.egressAllowCidrs.length
  const setInternal = (on: boolean) =>
    run(
      async () =>
        void toastResult(
          await updateWorkspace(w.id, { webAllowInternalEgress: on }),
          on ? "Web apps can now reach internal networks" : "Web apps now reach the public internet only",
        ),
    )
  return (
    <>
      <PageHeader
        title="Web apps"
        description="Web apps, APIs and dashboards this workspace hosts from its files. Workspace Admins add, change and turn off apps; any member can restart them and read their logs."
        actions={
          member && hosting ? (
            <Button asChild variant="outline">
              <Link to={`/w/${w.id}/apps`}>Open Web apps</Link>
            </Button>
          ) : undefined
        }
      />
      {!hosting && (
        <div className="mb-5">
          <HostingOffNote w={w} />
        </div>
      )}
      <Section title="Apps">{member ? <WebSitesList w={w} /> : <Callout>You aren't a member of this workspace, so you can't see its apps.</Callout>}</Section>
      {hosting && (member || sys) && (
        <Section>
          <WebSandboxPanel w={w} />
        </Section>
      )}
      <Section title="Network">
        <Rows>
          <Row
            label="Let web apps reach internal networks"
            htmlFor="web-internal"
            description={`${sys ? "" : `${SYS_ONLY} `}When off, apps reach the public internet only. When on, they can also reach the internal networks this workspace is allowed to reach, such as a company database. Nothing apps do gets automatic safety checks, so leave this off unless an app needs it.${sys && noRanges ? " No internal networks are allowed for this workspace yet, so this has no effect for now." : ""}`}
          >
            <Switch id="web-internal" checked={w.webAllowInternalEgress} disabled={!sys || busy} onCheckedChange={(v) => void setInternal(v)} />
          </Row>
        </Rows>
      </Section>
    </>
  )
}

function Services({ w, sys }: { w: Workspace; sys: boolean }) {
  const db = useDb()
  const me = useMe()
  const [busy, run] = useBusy()
  const member = isMember(db, me, w)
  const on = servicesOn(db)
  const noRanges = w.egressAllowCidrs.length === 0 && !db.admin?.network.egressAllowCidrs.length
  const setInternal = (v: boolean) =>
    run(
      async () =>
        void toastResult(
          await updateWorkspace(w.id, { serviceAllowInternalEgress: v }),
          v ? "Services can now reach internal networks" : "Services now reach the public internet only",
        ),
    )
  return (
    <>
      <PageHeader
        title="Services & volumes"
        description="Databases, caches and other containers that keep running for this workspace. Workspace Admins add, change, update and turn off services; any member can connect to them, restart them and read their logs."
        actions={
          member ? (
            <Button asChild variant="outline">
              <Link to={`/w/${w.id}/services`}>Open Services</Link>
            </Button>
          ) : undefined
        }
      />
      {!on && (
        <div className="mb-5">
          <ServicesOffNote w={w} />
        </div>
      )}
      {member ? (
        <ServicesTabs w={w} />
      ) : (
        <Section title="Services">
          <Callout>You aren't a member of this workspace, so you can't see its services and volumes.</Callout>
        </Section>
      )}
      <Section>
        <ServiceSandboxPanel w={w} />
      </Section>
      <Section title="Network">
        <Rows>
          <Row
            label="Let services reach internal networks"
            htmlFor="service-internal"
            description={`${sys ? "" : `${SYS_ONLY} `}When off, services and their image downloads reach the public internet only. When on, they can also reach the internal networks this workspace is allowed to reach, such as a company image registry. Nothing services do gets automatic safety checks, so leave this off unless a service needs it.${sys && noRanges ? " No internal networks are allowed for this workspace yet, so this has no effect for now." : ""}`}
          >
            <Switch id="service-internal" checked={w.serviceAllowInternalEgress} disabled={!sys || busy} onCheckedChange={(v) => void setInternal(v)} />
          </Row>
        </Rows>
      </Section>
    </>
  )
}

function Members({ w, sys }: { w: Workspace; sys: boolean }) {
  const db = useDb()
  const me = useMe()
  const ids = workspaceMembers(db, w)
  const members = db.users.filter((u) => ids.includes(u.id))
  return (
    <>
      <PageHeader
        title="Members"
        description={
          w.ownerKind === "group"
            ? `Everyone in the group “${ownerLabel(db, w)}” can use this workspace. Membership is managed on the group by a System Admin.`
            : "Personal workspaces have exactly one member: their owner."
        }
      />
      <Section
        actions={
          sys && w.ownerKind === "group" ? (
            <Button asChild variant="outline">
              <Link to="/settings/admin/groups">Manage group</Link>
            </Button>
          ) : undefined
        }
      >
        <ul className="divide-y rounded-xl border bg-card">
          {members.map((u) => {
            const admin = isWorkspaceAdmin(db, u, w)
            return (
              <li key={u.id} className="flex items-center gap-3 px-4 py-3">
                <div className="flex size-8 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-medium uppercase">
                  {u.username.slice(0, 2)}
                </div>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium">
                    {u.username} {u.id === me.id && <span className="font-normal text-muted-foreground">(you)</span>}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {admin
                      ? "Can change settings, manage schedules and approve everything"
                      : w.approvalPolicy === "any_member"
                        ? "Can run sessions and approve requests"
                        : "Can run sessions and approve requests in sessions they drive"}
                  </p>
                </div>
                {u.disabled && <Pill tone="amber">Disabled</Pill>}
                <RolePill admin={admin} />
              </li>
            )
          })}
          {members.length === 0 && <li className="px-4 py-3 text-sm text-muted-foreground">This group has no members.</li>}
        </ul>
        {w.ownerKind === "group" && activeAdmins(db, w.ownerId).length === 0 && (
          <div className="mt-3">
            <Callout tone="amber" title="No active Workspace Admin">
              Scheduled runs are blocked and settings can't be changed until a System Admin makes someone a group admin.
            </Callout>
          </div>
        )}
      </Section>
    </>
  )
}

function Danger({ w, sys }: { w: Workspace; sys: boolean }) {
  const db = useDb()
  const me = useMe()
  const navigate = useNavigate()
  const [, run] = useBusy()
  const can = sys || (w.ownerKind === "user" && w.ownerId === me.id)
  return (
    <>
      <PageHeader title="Delete workspace" description="Permanently remove this workspace and everything in it." />
      <div className="rounded-xl border border-destructive/40 bg-card p-4">
        <p className="text-sm font-medium">Delete “{w.name}”</p>
        <p className="mt-1 text-sm text-muted-foreground">
          Files, caches, uploads, services with their volumes, session history, logs, schedules and settings are deleted. Active sessions are aborted. This
          cannot be undone.
        </p>
        {!can && (
          <p className="mt-2 text-[0.8125rem] text-muted-foreground">
            {w.ownerKind === "group" ? "Only a System Admin can delete a group workspace." : "Only the owner can delete a personal workspace."}
          </p>
        )}
        <Button
          variant="destructive"
          className="mt-3"
          disabled={!can}
          onClick={() =>
            void run(async () => {
              const outsider = !isMember(db, me, w)
              if (await confirmDeleteWorkspace(w)) navigate(outsider ? "/settings/admin/workspaces" : "/")
            })
          }
        >
          <Trash2Icon /> Delete workspace
        </Button>
      </div>
    </>
  )
}

export function WorkspaceSection({ workspace: w, section }: { workspace: Workspace; section: string }) {
  const db = useDb()
  const me = useMe()
  const admin = isWorkspaceAdmin(db, me, w)
  const sys = isSysAdmin(me)
  const body = (() => {
    switch (section) {
      case "general":
        return <General w={w} admin={admin} />
      case "instructions":
        return <WorkspaceInstructionsSettings w={w} admin={admin} member={isMember(db, me, w)} />
      case "models":
        return <Models w={w} admin={admin} sys={sys} />
      case "resources":
        return <Resources w={w} admin={admin} />
      case "shared":
        return <Shared w={w} admin={admin || sys} />
      case "safety":
        return <Safety w={w} admin={admin} />
      case "budgets":
        return <Budgets w={w} admin={admin} sys={sys} />
      case "notifications":
        return (
          <>
            <PageHeader
              title="Notifications"
              description="Send this workspace's events to a shared webhook, for example an on-call pager or a chat channel. Members also get their own notifications in the inbox."
            />
            {admin ? (
              <ChannelsManager ownerKind="workspace" ownerId={w.id} title="Workspace webhooks" description="New webhooks start with all events selected." />
            ) : (
              <Callout>
                Only Workspace Admins can see and change this workspace's webhooks. Your own notification channels are under Account → Notifications.
              </Callout>
            )}
          </>
        )
      case "ssh":
        return <SshAccess w={w} admin={admin} sys={sys} />
      case "web":
        return <WebApps w={w} sys={sys} />
      case "services":
        return <Services w={w} sys={sys} />
      case "members":
        return <Members w={w} sys={sys} />
      case "danger":
        return <Danger w={w} sys={sys} />
      default:
        return null
    }
  })()
  return (
    <>
      {!isMember(db, me, w) && (
        <div className="mb-5">
          <Callout title="You're viewing this workspace as a System Admin">
            You aren't a member, so you can't change its workspace-level settings. You can set its quota, daily ceiling and network rules in Admin → Workspaces,
            choose its AI model preset, let its SSH sandboxes, web apps and services reach internal networks, stop or restart its web and service sandboxes, and
            delete it.
          </Callout>
        </div>
      )}
      {body}
    </>
  )
}
