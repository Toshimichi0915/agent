import { cn } from "cn"
import {
  BanIcon,
  CalendarClockIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  CircleXIcon,
  ClockIcon,
  GlobeLockIcon,
  HandIcon,
  KeyRoundIcon,
  PlugIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
} from "lucide-react"
import * as React from "react"
import { Link, useLocation, useNavigate } from "react-router"

import { MAX_SESSION_TITLE } from "@shared/model"
import { DialogForm, FieldBlock } from "@/components/editors"
import { Callout, KindBadge, Pill, toastResult, type Tone } from "@/components/shared"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"
import { abortSession, followUpSession, renameSession } from "@/lib/actions"
import { plural } from "@/lib/format"
import { errorText, liveStatusLabel, statusLabel, workingInBackground, type Block } from "@/lib/sessions"
import { confirm } from "@/lib/store"
import { toast } from "@/lib/toast"
import type { Credential, ID, McpServer, SafetyReason, ScheduleMode, Session, SessionStatus } from "@/lib/types"

export const ACCESS_NOTE =
  "Nothing is selected by default. When a session has access to something, its risky actions get an automatic safety check before they run."

export function BlockedNotice({
  block,
  title,
  id,
  className,
  children,
}: {
  block: Pick<Block, "text" | "fix"> | null
  title: string
  id?: string
  className?: string
  children?: React.ReactNode
}) {
  const { pathname } = useLocation()
  if (!block) return null
  return (
    <div id={id} className={className}>
      <Callout tone="amber" title={title}>
        {block.text}
        {children}
        {block.fix && block.fix.to !== pathname && (
          <>
            {" "}
            <Link to={block.fix.to} className="font-medium underline underline-offset-2">
              {block.fix.label}
            </Link>
          </>
        )}
      </Callout>
    </div>
  )
}

export function ModeBadge({ mode, plain }: { mode: ScheduleMode; plain?: boolean }) {
  if (mode === "script")
    return (
      <Pill focusable={!plain} title={plain ? undefined : "Notify only: the AI never runs. The Workspace Admins get a notification instead."}>
        Notify only
      </Pill>
    )
  if (plain) return <Pill tone={mode === "plan" ? "sky" : "violet"}>{mode === "plan" ? "Plan" : "Execution"}</Pill>
  return mode === "plan" ? (
    <Pill tone="sky" focusable title="Plan mode: the agent can read and research, but nothing it does changes your files">
      Plan
    </Pill>
  ) : (
    <Pill tone="violet" focusable title="Execution mode: the agent can change files, use the internet and use the access a person approved">
      Execution
    </Pill>
  )
}

const SAFETY_REASONS: Record<SafetyReason, string> = {
  always: "the workspace is set to always check",
  workspace_network: "a System Admin let this workspace reach internal network addresses",
  server_network: "a System Admin let every workspace reach internal network addresses",
  credentials: "a credential is in use",
  connectors: "a connector is in use",
  private_data: "the agent has read private data",
  earlier_access: "earlier Execution work in this session had credentials, connectors or internal network access",
}

export const safetyReasonList = (reasons: SafetyReason[]) =>
  new Intl.ListFormat("en", { type: "conjunction" }).format(reasons.map((reason) => SAFETY_REASONS[reason]))

const WEB_RESTRICTED =
  "This session was started by an untrusted chat message. Until a person replies here, the agent can't search the web and can only open pages whose address appeared in public content: a public chat message, a public data source or a page it already opened."

export function safetyText(s: Session): string {
  if (s.safety === "web_restricted") return `Limited. ${WEB_RESTRICTED}`
  if (s.safety === "on") {
    const checked =
      s.mode === "plan"
        ? "the agent's web searches and page visits before they run, to catch attempts to send private or internal information out. Visits to addresses that came from a person or from public content aren't checked"
        : "risky actions (commands, browsing, connector and web requests) before they run, to catch ones that misuse its access or send information out"
    return `On, because ${safetyReasonList(s.safetyReasons)}. A second AI model checks ${checked}.`
  }
  return s.mode === "plan"
    ? "Off. Web searches and page visits aren't checked, because this session hasn't read private data and the workspace can't reach internal network addresses. The agent could still send workspace files or messages out through a web address; if the code is confidential, a Workspace Admin can turn on \"Always check every session\"."
    : "Off. This session has no credentials, connectors, private data or internal network access, and the workspace isn't set to always check."
}

export function SafetyBadge({ session }: { session: Session }) {
  if (session.safety === "web_restricted") {
    return (
      <Pill tone="amber" icon={<GlobeLockIcon />} focusable title={WEB_RESTRICTED}>
        Web restricted
      </Pill>
    )
  }
  if (session.safety === "off") return null
  return (
    <Pill
      tone="emerald"
      icon={<ShieldCheckIcon />}
      focusable
      title={`A second AI model checks ${session.mode === "plan" ? "web searches and visits to new addresses" : "risky actions"} before they run, because ${safetyReasonList(session.safetyReasons)}.`}
    >
      Safety checks on
    </Pill>
  )
}

export function ScheduledBadge({ plain }: { plain?: boolean }) {
  return (
    <Pill
      icon={<CalendarClockIcon />}
      focusable={!plain}
      title={plain ? undefined : "A scheduled run works on its own. You can watch or stop it, but not reply to it."}
    >
      Scheduled
    </Pill>
  )
}

const STATUS_ICON = {
  queued: [ClockIcon, "text-muted-foreground"],
  awaiting_approval: [HandIcon, "text-amber-600 dark:text-amber-400"],
  classifier_halted: [ShieldAlertIcon, "text-rose-600 dark:text-rose-400"],
  waiting: [CircleDashedIcon, "text-muted-foreground"],
  done: [CircleCheckIcon, "text-muted-foreground"],
  failed: [CircleXIcon, "text-rose-600 dark:text-rose-400"],
  aborted: [BanIcon, "text-muted-foreground"],
} as const

export function StatusIcon({ status, background, className }: { status: SessionStatus; background?: boolean; className?: string }) {
  if (status === "waiting" && background) return <Spinner decorative className={cn("size-3.5 text-sky-600 dark:text-sky-400", className)} />
  if (status === "running") return <Spinner decorative className={cn("size-3.5 text-emerald-600 dark:text-emerald-400", className)} />
  const [Icon, color] = STATUS_ICON[status]
  return <Icon aria-hidden className={cn("size-3.5 shrink-0", color, className)} />
}

const STATUS_TONE: Partial<Record<SessionStatus, Tone>> = { running: "emerald", awaiting_approval: "amber", classifier_halted: "rose", failed: "rose" }

export function StatusBadge({ session: s, plain }: { session: Pick<Session, "status" | "error" | "isScheduled" | "activeSubagents">; plain?: boolean }) {
  const background = workingInBackground(s) > 0
  return (
    <Pill
      tone={background ? "sky" : STATUS_TONE[s.status]}
      icon={<StatusIcon status={s.status} background={background} className="text-current" />}
      focusable={!!s.error}
      title={s.error && !plain ? `${statusLabel(s)} because ${errorText(s.error)}.` : undefined}
    >
      {liveStatusLabel(s)}
    </Pill>
  )
}

export function RenameSessionForm({ session, onDone }: { session: Session; onDone: () => void }) {
  const [draft, setDraft] = React.useState<string | null>(null)
  const title = draft ?? session.title
  return (
    <DialogForm
      title="Rename session"
      description="The title is shown in the session list of everyone in this workspace."
      submitLabel="Rename"
      canSubmit={!!title.trim()}
      save={() => renameSession(session.id, title.trim())}
      onSaved={() => {
        toast.success("Session renamed")
        onDone()
      }}
      onCancel={onDone}
    >
      <FieldBlock label="Title" htmlFor="session-title">
        <Input id="session-title" value={title} onChange={(e) => setDraft(e.target.value)} maxLength={MAX_SESSION_TITLE} autoFocus />
      </FieldBlock>
    </DialogForm>
  )
}

export async function confirmAbort(s: Session, waitingMessages = 0): Promise<void> {
  const discarded = waitingMessages ? ` ${plural(waitingMessages, "message")} the agent hasn't read yet will be discarded.` : ""
  const helpers = s.activeSubagents ? ` ${plural(s.activeSubagents, "subagent")} still working ${s.activeSubagents === 1 ? "is" : "are"} stopped too.` : ""
  const confirmed = await confirm({
    title: s.isScheduled ? "Abort this scheduled run?" : "Abort this session?",
    description: `The agent stops immediately and the session can't be continued. Files it already changed in the workspace are kept.${helpers}${discarded}`,
    confirmText: s.isScheduled ? "Abort run" : "Abort session",
    destructive: true,
  })
  if (confirmed) toastResult(await abortSession(s.id), s.isScheduled ? "Run aborted" : "Session aborted")
}

export function useFollowUp() {
  const navigate = useNavigate()
  return async (s: Session) => {
    const r = await followUpSession(s.id)
    if (toastResult(r)) navigate(`/w/${s.workspaceId}/s/${r.value}`)
  }
}

const toggled = (list: ID[], id: ID) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id])

export function envClashes(credentials: Credential[]): { key: string; names: string[] }[] {
  const owners = new Map<string, string[]>()
  for (const c of credentials) for (const e of c.env) owners.set(e.key, [...(owners.get(e.key) ?? []), c.name])
  return [...owners].filter(([, names]) => names.length > 1).map(([key, names]) => ({ key, names }))
}

function domainOverlaps(credentials: Credential[]): { names: string[]; domains: string[] }[] {
  const signIns = credentials.filter((c) => c.kind === "storage_state")
  return signIns.flatMap((a, i) =>
    signIns.slice(i + 1).flatMap((b) => {
      const shared = a.targetDomains.flatMap((x) =>
        b.targetDomains.filter((y) => x === y || x.endsWith(`.${y}`) || y.endsWith(`.${x}`)).map((y) => (x.length > y.length ? x : y)),
      )
      return shared.length ? [{ names: [a.name, b.name], domains: [...new Set(shared)] }] : []
    }),
  )
}

export function SignInOverlaps({ credentials, hint }: { credentials: Credential[]; hint?: string }) {
  return domainOverlaps(credentials).map((overlap) => (
    <Callout key={overlap.names.join()} tone="amber" title={`${overlap.names.join(" and ")} both sign in to ${overlap.domains.join(", ")}`}>
      Only one of them will be used there.{hint && ` ${hint}`}
    </Callout>
  ))
}

export function ResourceChecklist({
  credentials,
  connectors,
  credentialIds,
  mcpServerIds,
  onChange,
  disabled,
  credentialsLabelledBy,
  empty = "No credentials or connectors are turned on for this workspace. A Workspace Admin can turn them on in Workspace settings.",
}: {
  credentials: Credential[]
  connectors: McpServer[]
  credentialIds: ID[]
  mcpServerIds: ID[]
  onChange: (credentialIds: ID[], mcpServerIds: ID[]) => void
  disabled?: boolean
  credentialsLabelledBy?: string
  empty?: string
}) {
  if (!credentials.length && !connectors.length) return <p className="text-sm text-muted-foreground">{empty}</p>
  const row = "flex cursor-pointer items-start gap-2.5 rounded-md px-1.5 py-1.5 hover:bg-muted/50 has-disabled:cursor-not-allowed"
  const ticked = credentials.filter((c) => credentialIds.includes(c.id))
  return (
    <div className="space-y-3">
      {credentials.length > 0 && (
        <fieldset disabled={disabled} aria-labelledby={credentialsLabelledBy}>
          {!credentialsLabelledBy && <legend className="mb-1 text-xs font-medium text-muted-foreground">Credentials</legend>}
          {credentials.map((c) => (
            <label key={c.id} className={row}>
              <Checkbox
                className="mt-0.5"
                disabled={disabled}
                checked={credentialIds.includes(c.id)}
                onCheckedChange={() => onChange(toggled(credentialIds, c.id), mcpServerIds)}
              />
              <span className="min-w-0 flex-1 text-sm">
                <span className="flex flex-wrap items-center gap-1.5">
                  <KeyRoundIcon className="size-3.5 text-muted-foreground" aria-hidden />
                  <span className="font-mono text-[0.8125rem]">{c.name}</span>
                  <KindBadge kind={c.kind} />
                </span>
                <span className="block text-xs break-words text-muted-foreground">
                  {c.description || (c.kind === "env" ? c.env.map((e) => e.key).join(", ") : c.targetDomains.join(", "))}
                </span>
              </span>
            </label>
          ))}
        </fieldset>
      )}
      {connectors.length > 0 && (
        <fieldset disabled={disabled}>
          <legend className="mb-1 text-xs font-medium text-muted-foreground">Connectors</legend>
          {connectors.map((m) => (
            <label key={m.id} className={row}>
              <Checkbox
                className="mt-0.5"
                disabled={disabled}
                checked={mcpServerIds.includes(m.id)}
                onCheckedChange={() => onChange(credentialIds, toggled(mcpServerIds, m.id))}
              />
              <span className="min-w-0 flex-1 text-sm">
                <span className="flex flex-wrap items-center gap-1.5">
                  <PlugIcon className="size-3.5 text-muted-foreground" aria-hidden />
                  <span className="font-mono text-[0.8125rem]">{m.name}</span>
                </span>
                <span className="block text-xs break-all text-muted-foreground">{m.description || m.url}</span>
              </span>
            </label>
          ))}
        </fieldset>
      )}
      <SignInOverlaps credentials={ticked} hint={disabled ? undefined : "Untick one to choose."} />
      {envClashes(ticked).map((clash) => (
        <Callout key={clash.key} tone="rose" title={`${clash.key} is set by ${clash.names.join(" and ")}`}>
          Two credentials used together can't set the same variable.{!disabled && " Untick one of them."}
        </Callout>
      ))}
    </div>
  )
}
