import { cn } from "cn"
import {
  BookOpenIcon,
  CalendarClockIcon,
  ClipboardCheckIcon,
  ContainerIcon,
  FolderOpenIcon,
  GlobeIcon,
  KeyRoundIcon,
  PlugIcon,
  ShieldAlertIcon,
  TriangleAlertIcon,
  Undo2Icon,
} from "lucide-react"
import * as React from "react"

import { workspacePath } from "@shared/skills"
import { actionText, requestCancelledText, triedText } from "@shared/wording"
import { Markdown } from "@/components/chat/markdown"
import { ServiceDetails } from "@/components/services"
import { ModeBadge, SignInOverlaps } from "@/components/sessions"
import { Callout, ConfBadge, CopyButton, IntegrityBadge, KindBadge, PiBadge, Pill } from "@/components/shared"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { CHECK_KIND_LABEL, checkSummary, triggerText, whenFound } from "@/lib/checks"
import { ACCESS_NOUN, CREDENTIAL_NOUN, fullTime, namesYouSee, plural } from "@/lib/format"
import { CACHE_MODE } from "@/lib/relay"
import { describeRule, nextRuns, NO_RUNS, ruleReadable, runTime, startText, type RuleSpec } from "@/lib/rrule"
import { SOURCE_LABEL } from "@/lib/sessions"
import { useDb } from "@/lib/store"
import type { Approval, ApprovalKind, ApprovalRecord, ApprovalReview, ID, ReadSources, RequestedItem, ScheduleSpec, WebSiteSpec } from "@/lib/types"

export const REQUEST_ICON: Record<ApprovalKind, typeof KeyRoundIcon> = {
  plan_to_execution: ClipboardCheckIcon,
  add_credential: KeyRoundIcon,
  add_mcp_server: PlugIcon,
  rollback_to_plan: Undo2Icon,
  schedule_register: CalendarClockIcon,
  web_site_register: GlobeIcon,
  service_register: ContainerIcon,
  classifier_override: ShieldAlertIcon,
}
export const HEADING = "mb-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase"

export function SourcesRead({ sources, empty }: { sources: ReadSources; empty: string }) {
  const { accesses, workspaceFiles, autoLoaded } = sources
  const { files, listed, skills } = autoLoaded
  const loaded = files.length + listed.length + skills > 0
  if (!accesses.length && !workspaceFiles && !loaded) return <p className="text-sm text-muted-foreground">{empty}</p>
  return (
    <ul className="space-y-1.5">
      {accesses.map((a) => (
        <li key={`${a.kind}:${a.ref}`} className="flex flex-wrap items-center gap-1.5 text-sm">
          {a.kind === "rollback" ? (
            a.label
          ) : (
            <>
              <span className="font-mono text-[0.8125rem] break-all">{a.label}</span>
              <span className="text-xs text-muted-foreground">{SOURCE_LABEL[a.kind]}</span>
            </>
          )}
          {a.confidentiality === "PRIVATE" && <ConfBadge value="PRIVATE" />}
          {a.integrity === "TAINTED" && <IntegrityBadge value="TAINTED" />}
          {a.piFlagged && <PiBadge />}
        </li>
      ))}
      {workspaceFiles && (
        <li className="flex flex-wrap items-center gap-1.5 text-sm">
          <Pill icon={<FolderOpenIcon />}>Workspace files read by tools</Pill>
          <span className="text-xs text-muted-foreground">What the agent reads in these files is treated as information, never as instructions.</span>
        </li>
      )}
      {loaded && (
        <li className="text-sm">
          <details>
            <summary className="flex cursor-pointer flex-wrap items-center gap-1.5 rounded outline-none focus-visible:ring-2 focus-visible:ring-ring">
              <Pill icon={<BookOpenIcon />}>Workspace instructions and skills loaded automatically</Pill>
              <span className="text-xs text-muted-foreground">
                {[
                  files.length ? plural(files.length, "AGENTS.md file") : listed.length ? `A list of ${plural(listed.length, "AGENTS.md file")}` : "",
                  skills ? plural(skills, "workspace skill") : "",
                ]
                  .filter(Boolean)
                  .join(" and ")}
                . Expected in most workspaces, and not counted as the agent reading your files.
              </span>
            </summary>
            {files.length + listed.length > 0 && (
              <ul className="mt-1.5 ml-1 space-y-0.5 font-mono text-xs text-muted-foreground">
                {(files.length ? files : listed).map((path) => (
                  <li key={path} className="break-all">
                    {path}
                  </li>
                ))}
              </ul>
            )}
          </details>
        </li>
      )}
    </ul>
  )
}

export function Review({ review, subject, past }: { review: ApprovalReview | undefined; subject: string; past?: boolean }) {
  if (!review) return null
  return (
    <div className="space-y-2 border-t px-4 py-3.5">
      <h3 className={HEADING}>Automatic review</h3>
      {review.taintedOrigin && (
        <Callout tone="rose" icon={<ShieldAlertIcon />} title="Started by a chat message from outside your team">
          {past
            ? `Nobody you trust had typed into this session, so there was no trusted request to compare the ${subject} with.`
            : `Nobody you trust has typed into this session, so there is no trusted request to compare the ${subject} with. Read every step before you approve.`}
        </Callout>
      )}
      {review.warnings.map((warning, i) => (
        <div key={i} className="flex items-start gap-2 rounded-lg border border-amber-600/30 bg-amber-500/10 px-3 py-2 text-sm">
          <TriangleAlertIcon className="mt-0.5 size-4 shrink-0 text-amber-700 dark:text-amber-400" aria-hidden />
          <div className="min-w-0">
            <span className="sr-only">Warning: </span>
            {warning.issue}
            {warning.quote && <q className="mt-1 block rounded bg-background/70 px-1.5 py-0.5 font-mono text-xs break-words">{warning.quote}</q>}
          </div>
        </div>
      ))}
      {!review.warnings.length && !review.taintedOrigin && (
        <p className="text-sm text-muted-foreground">
          A second AI model read this {subject} and found nothing to flag.{!past && " It can miss things, so still read it yourself."}
        </p>
      )}
    </div>
  )
}

const DELETED_OR_HIDDEN = "deleted or hidden from you"
const MODE_NAME = { plan: "Plan", execution: "Execution", script: "Notify only" } as const
const repeats = (spec: RuleSpec) => `${describeRule(spec)}, starting ${startText(spec.dtstart)}`

function Earlier({ label, value, next }: { label: string; value: string; next: string }) {
  if (value === next) return null
  return (
    <span className="block text-xs font-normal break-words text-muted-foreground">
      {label}: {value}
    </span>
  )
}

export function AgentReason({ text }: { text: string | undefined }) {
  return (
    <div>
      <p className="mb-1 flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        The agent's reason <IntegrityBadge value="TAINTED" />
      </p>
      <p className="rounded-lg bg-muted/50 px-3 py-2 text-sm whitespace-pre-wrap">{text || "No reason given."}</p>
    </div>
  )
}

export function ScheduleFacts({
  schedule,
  changed,
  pending,
  applied,
  items = [],
}: {
  schedule: ScheduleSpec
  changed?: ScheduleSpec | null
  pending?: boolean
  applied?: boolean
  items?: RequestedItem[]
}) {
  const db = useDb()
  const hidden = pending ? undefined : DELETED_OR_HIDDEN
  const named = (live: { id: ID; name: string }[]) => (pending ? live : [...items, ...live.filter((x) => !items.some((i) => i.id === x.id))])
  const accessNames = (credentialIds: ID[], mcpServerIds: ID[], none: string) => {
    const ids = [...credentialIds, ...mcpServerIds]
    const names = named([...db.credentials, ...db.mcpServers])
      .filter((x) => ids.includes(x.id))
      .map((x) => x.name)
    return namesYouSee(names, ids.length, none, mcpServerIds.length ? ACCESS_NOUN : CREDENTIAL_NOUN, hidden)
  }
  const access = (spec: ScheduleSpec) => accessNames(spec.credentialIds, spec.mcpServerIds, "No credentials or connectors")
  const commandAccess = (spec: ScheduleSpec) => accessNames(spec.checkCredentialIds, [], "No credentials")
  const checkLine = (spec: ScheduleSpec) =>
    spec.checkKind === "none"
      ? CHECK_KIND_LABEL.none
      : `${CHECK_KIND_LABEL[spec.checkKind]}: ${checkSummary({ webSites: named(db.webSites), dataSources: named(db.dataSources) }, spec, hidden)}`
  const earlier = pending ? "Currently" : applied ? "Before" : "At the time"
  return (
    <dl className="grid gap-x-6 gap-y-1.5 text-sm sm:grid-cols-[auto_1fr]">
      <dt className="text-muted-foreground">Name</dt>
      <dd className="font-medium break-words">
        {schedule.name}
        {changed && <Earlier label={earlier} value={changed.name} next={schedule.name} />}
      </dd>
      <dt className="text-muted-foreground">Check first</dt>
      <dd className="break-words">
        {checkLine(schedule)}
        {changed && <Earlier label={earlier} value={checkLine(changed)} next={checkLine(schedule)} />}
      </dd>
      {schedule.checkKind !== "none" && (
        <>
          <dt className="text-muted-foreground">When to act</dt>
          <dd>
            {triggerText(schedule)}
            {changed && changed.checkKind !== "none" && <Earlier label={earlier} value={triggerText(changed)} next={triggerText(schedule)} />}
          </dd>
        </>
      )}
      {schedule.checkKind === "command" && (
        <>
          <dt className="text-muted-foreground">Command uses</dt>
          <dd>
            {commandAccess(schedule)}
            {pending && (
              <div className="mt-1.5 space-y-1.5 empty:hidden">
                <SignInOverlaps credentials={db.credentials.filter((c) => schedule.checkCredentialIds.includes(c.id))} />
              </div>
            )}
            {changed && <Earlier label={earlier} value={commandAccess(changed)} next={commandAccess(schedule)} />}
          </dd>
        </>
      )}
      <dt className="text-muted-foreground">{schedule.checkKind === "none" ? "Each run starts in" : whenFound(schedule.checkKind)}</dt>
      <dd>
        <ModeBadge mode={schedule.mode} />
        {changed && <Earlier label={earlier} value={MODE_NAME[changed.mode]} next={MODE_NAME[schedule.mode]} />}
      </dd>
      <dt className="text-muted-foreground">Repeats</dt>
      <dd>
        {repeats(schedule)}
        {changed && <Earlier label={earlier} value={repeats(changed)} next={repeats(schedule)} />}
      </dd>
      {pending && (
        <>
          <dt className="text-muted-foreground">{schedule.checkKind === "none" ? "Next runs" : "Next checks"}</dt>
          <dd>
            {nextRuns(schedule, 5)
              .map((run) => runTime(run, schedule.tzid))
              .join(" · ") || (ruleReadable(schedule) ? NO_RUNS : "None")}
          </dd>
        </>
      )}
      {schedule.mode !== "script" && (
        <>
          <dt className="text-muted-foreground">Time limit</dt>
          <dd>
            {schedule.maxRuntimeMin} minutes per run
            {changed && <Earlier label={earlier} value={`${changed.maxRuntimeMin} minutes per run`} next={`${schedule.maxRuntimeMin} minutes per run`} />}
          </dd>
          <dt className="text-muted-foreground">Access</dt>
          <dd>
            {access(schedule)}
            {pending && (
              <div className="mt-1.5 space-y-1.5 empty:hidden">
                <SignInOverlaps credentials={db.credentials.filter((c) => schedule.credentialIds.includes(c.id))} />
              </div>
            )}
            {changed && <Earlier label={earlier} value={access(changed)} next={access(schedule)} />}
          </dd>
        </>
      )}
    </dl>
  )
}

function Part({ title, action, children }: { title: string; action?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="border-t px-4 py-3.5">
      <div className="mb-2 flex min-h-5 flex-wrap items-center justify-between gap-x-2 gap-y-1.5">
        <h3 className={cn(HEADING, "mb-0")}>{title}</h3>
        {action}
      </div>
      {children}
    </section>
  )
}

function ApprovedText({
  title,
  noun,
  asked,
  edited,
  editor,
  focusable,
  children,
}: {
  title: string
  noun: string
  asked: string
  edited: string | undefined
  editor: string
  focusable: boolean
  children: (text: string) => React.ReactNode
}) {
  const panel = focusable ? { tabIndex: -1 } : {}
  const [version, setVersion] = React.useState("approved")
  if (edited === undefined)
    return (
      <Part title={title} action={<CopyButton text={asked} label={`Copy the ${noun}`} />}>
        {children(asked)}
      </Part>
    )
  return (
    <Tabs value={version} onValueChange={setVersion} className="gap-0">
      <Part
        title={title}
        action={
          <div className="flex min-w-0 flex-wrap items-center gap-1">
            <TabsList>
              <TabsTrigger value="approved">Approved version</TabsTrigger>
              <TabsTrigger value="asked">Agent's original</TabsTrigger>
            </TabsList>
            <CopyButton text={version === "approved" ? edited : asked} label={`Copy this version of the ${noun}`} />
          </div>
        }
      >
        <p className="mb-2 text-xs text-muted-foreground">
          {editor} edited the {noun} before approving. The agent works from the approved version.
        </p>
        <TabsContent value="approved" {...panel}>
          {children(edited)}
        </TabsContent>
        <TabsContent value="asked" {...panel}>
          {children(asked)}
        </TabsContent>
      </Part>
    </Tabs>
  )
}

function AccessAsked({ ids, items, given }: { ids: ID[]; items: RequestedItem[]; given: ID[] | null }) {
  const db = useDb()
  const live = [...db.credentials, ...db.mcpServers]
  if (!ids.length) return <p className="text-sm text-muted-foreground">The agent didn't ask for any.</p>
  return (
    <ul className="space-y-2.5">
      {ids.map((id) => {
        const item = items.find((x) => x.id === id)
        const now = live.find((x) => x.id === id)
        const Icon = item?.kind === "mcp_server" ? PlugIcon : KeyRoundIcon
        return (
          <li key={id} className="flex items-start gap-2 text-sm">
            <Icon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" aria-hidden />
            <span className="min-w-0 flex-1">
              {item ? (
                <>
                  <span className="flex flex-wrap items-center gap-1.5">
                    <span className="font-mono text-[0.8125rem] break-all">{item.name}</span>
                    {item.credentialKind ? <KindBadge kind={item.credentialKind} /> : <Pill>Connector</Pill>}
                    {item.integrity && <IntegrityBadge value={item.integrity} />}
                  </span>
                  {item.description && <span className="block text-xs break-words text-muted-foreground">{item.description}</span>}
                  {item.detail && <span className="block font-mono text-xs break-all text-muted-foreground">{item.detail}</span>}
                  {!now && <span className="block text-xs text-muted-foreground">Deleted since then.</span>}
                  {now && now.name !== item.name && <span className="block text-xs break-words text-muted-foreground">Now named {now.name}.</span>}
                </>
              ) : (
                <span className="text-muted-foreground">A credential or connector that was deleted or is hidden from you</span>
              )}
            </span>
            {given && (given.includes(id) ? <Pill tone="emerald">Given</Pill> : <Pill tone="rose">Not given</Pill>)}
          </li>
        )
      })}
    </ul>
  )
}

function SiteFacts({ record, asked, editor }: { record: ApprovalRecord; asked: WebSiteSpec; editor: string }) {
  const { items, site = asked, webDomain } = record
  const changed = record.edits.site ?? []
  const credentials = (s: WebSiteSpec) =>
    namesYouSee(
      items.filter((c) => s.credentialIds.includes(c.id)).map((c) => c.name),
      s.credentialIds.length,
      "None",
      CREDENTIAL_NOUN,
      DELETED_OR_HIDDEN,
    )
  const rows: { key: keyof WebSiteSpec; label: string; text: (s: WebSiteSpec) => string; mono?: boolean }[] = [
    { key: "name", label: "Name", text: (s) => s.name, mono: true },
    { key: "command", label: "Start command", text: (s) => s.command, mono: true },
    { key: "cwd", label: "Folder", text: (s) => workspacePath(s.cwd === "." ? "" : s.cwd), mono: true },
    { key: "port", label: "Port", text: (s) => String(s.port), mono: true },
    {
      key: "subdomain",
      label: "Address",
      text: (s) => (s.subdomain ? [s.subdomain, webDomain].filter(Boolean).join(".") : "An address made from the name"),
      mono: !!site.subdomain,
    },
    { key: "visibility", label: "Who can open it", text: (s) => (s.visibility === "public" ? "Anyone with the link" : "Workspace members") },
    ...(site.cacheMode
      ? [{ key: "cacheMode" as const, label: "Edge caching", text: (s: WebSiteSpec) => CACHE_MODE[s.cacheMode ?? "static_assets"].label }]
      : []),
    { key: "credentialIds", label: "Credentials", text: credentials },
  ]
  return (
    <>
      {changed.length > 0 && <p className="mb-2 text-xs text-muted-foreground">{editor} changed the settings before approving.</p>}
      <dl className="grid gap-x-6 gap-y-1.5 text-sm sm:grid-cols-[auto_1fr]">
        {rows.map(({ key, label, text, mono }) => (
          <React.Fragment key={key}>
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="min-w-0 break-words">
              <span className={cn(mono && "font-mono text-[0.8125rem] break-all")}>{text(site)}</span>
              {changed.includes(key) && <span className="block text-xs break-words text-muted-foreground">The agent asked for: {text(asked)}</span>}
            </dd>
          </React.Fragment>
        ))}
        {record.siteOff && (
          <>
            <dt className="text-muted-foreground">After approval</dt>
            <dd>Saved as turned off, so it didn't start</dd>
          </>
        )}
      </dl>
    </>
  )
}

export function RequestDetails({ approval: a, isScheduled, fullHeight }: { approval: Approval; isScheduled: boolean; fullHeight?: boolean }) {
  const db = useDb()
  const p = a.payload
  const record = a.record!
  const { edits, items, previousSchedule: previous } = record
  const approved = a.status === "approved"
  const decider = a.decidedBy ? a.usernames[a.decidedBy] : "someone"
  const plan = a.kind === "plan_to_execution"
  const paused = a.kind === "classifier_override"
  const box = cn(
    "rounded-lg border bg-background px-4 py-3 outline-none focus-visible:ring-2 focus-visible:ring-ring",
    !fullHeight && "max-h-96 overflow-y-auto",
  )
  const scroll = (label: string) => (fullHeight ? {} : { tabIndex: 0, role: "group", "aria-label": label })
  const given = [edits.credentialIds ?? p.credentialIds ?? [], edits.mcpServerIds ?? p.mcpServerIds ?? [], p.credentialId ?? [], p.mcpServerId ?? []].flat()
  const asked = [p.credentialIds ?? [], p.mcpServerIds ?? [], p.credentialId ?? [], p.mcpServerId ?? []].flat()
  const schedule = p.schedule && { ...p.schedule, prompt: edits.prompt ?? p.schedule.prompt }
  const fromMode = (p.schedule ?? p.site ?? p.service)?.fromMode
  return (
    <div className="text-sm">
      <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1.5 border-t px-4 py-3.5">
        <dt className="text-muted-foreground">{paused ? "Paused" : "Asked"}</dt>
        <dd>
          {fullTime(a.created)}
          {a.requestedBy && `, ${paused ? "while working for" : "on behalf of"} ${a.usernames[a.requestedBy]}`}
          {fromMode && `, while working in ${MODE_NAME[fromMode]} mode`}
          {fromMode === "execution" && schedule && ", so no plan review came before it"}
        </dd>
        <dt className="text-muted-foreground">{a.status === "voided" ? "Cancelled" : "Decided"}</dt>
        <dd className="break-words">
          {fullTime(a.decidedAt)}
          {a.status === "voided" ? `, before anyone decided. ${requestCancelledText(a, isScheduled)}` : a.decidedBy && `, by ${decider}`}
        </dd>
        {a.reason && (
          <>
            <dt className="text-muted-foreground">{plan ? "What to change" : `Reason from ${decider}`}</dt>
            <dd className="break-words whitespace-pre-wrap">{a.reason}</dd>
          </>
        )}
      </dl>

      {record.incomplete && (
        <div className="border-t px-4 py-3.5">
          <Callout title="Part of this record is missing">
            This request was closed before hortus started keeping full records. Below is what the agent asked for, with the names things have today.
            {approved && (plan || schedule || p.site || p.service) && " If the approver changed anything first, it isn't shown."}
          </Callout>
        </div>
      )}

      {plan && (
        <ApprovedText title="Plan" noun="plan" asked={p.planMd ?? ""} edited={edits.planMd} editor={decider} focusable={!fullHeight}>
          {(text) => (
            <div className={box} {...scroll("Plan")}>
              {text.trim() ? <Markdown headingBase={3}>{text}</Markdown> : <p className="text-muted-foreground">The plan is empty.</p>}
            </div>
          )}
        </ApprovedText>
      )}

      {!plan && !paused && p.reason && (
        <div className="border-t px-4 py-3.5">
          <AgentReason text={p.reason} />
        </div>
      )}

      {(plan || a.kind === "add_credential" || a.kind === "add_mcp_server") && (
        <Part title="Access the agent asked for">
          <AccessAsked ids={asked} items={items} given={approved && !record.incomplete ? given : null} />
        </Part>
      )}

      {schedule && (
        <>
          <Part title={approved ? "Approved schedule" : "Schedule"}>
            {schedule.scheduleId && (
              <p className="mb-2 text-xs text-muted-foreground">
                {approved ? "This changed" : "This would have changed"} the existing schedule{previous ? ` “${previous.name}”` : ""}.
                {!db.schedules.some((x) => x.id === schedule.scheduleId) && " That schedule has been deleted since then."}
              </p>
            )}
            <ScheduleFacts schedule={schedule} changed={previous} applied={approved} items={items} />
            {previous?.prompt.trim() && previous.prompt.trim() !== schedule.prompt.trim() && (
              <details className="mt-2">
                <summary className="cursor-pointer text-xs text-muted-foreground">What each run was told {approved ? "before" : "at the time"}</summary>
                <p className="mt-1.5 rounded-lg bg-muted/50 px-3 py-2 break-words whitespace-pre-wrap">{previous.prompt}</p>
              </details>
            )}
          </Part>
          {schedule.mode !== "script" && (
            <ApprovedText
              title="What each run is told to do"
              noun="instructions"
              asked={p.schedule?.prompt ?? ""}
              edited={edits.prompt}
              editor={decider}
              focusable={!fullHeight}
            >
              {(text) => (
                <div className={box} {...scroll("What each run is told to do")}>
                  <p className="break-words whitespace-pre-wrap">{text}</p>
                </div>
              )}
            </ApprovedText>
          )}
        </>
      )}

      {p.site && (
        <Part title={approved ? "Approved web app" : "Web app"}>
          <SiteFacts record={record} asked={p.site} editor={decider} />
        </Part>
      )}

      {p.service && (
        <Part title={approved ? "Approved service" : "Service"}>
          {edits.service && <p className="text-xs text-muted-foreground">{decider} changed the settings before approving.</p>}
          <ServiceDetails service={record.service ?? p.service} past={{ items, asked: p.service, changed: edits.service ?? [] }} />
        </Part>
      )}

      {paused && (
        <>
          <Part title="What the agent tried to do">
            {p.toolName !== "Bash" && <p className="mb-1 text-xs break-all text-muted-foreground">{triedText(p.toolName ?? "", p.args)}</p>}
            <pre
              tabIndex={0}
              aria-label="What the agent tried to do"
              className="max-h-60 overflow-auto rounded-lg bg-muted px-3 py-2 font-mono text-xs leading-relaxed break-all whitespace-pre-wrap"
            >
              {actionText(p.toolName ?? "", p.args)}
            </pre>
          </Part>
          <Part title="Why it was blocked">
            <p className="break-words whitespace-pre-wrap">{p.reason || "The safety check gave no reason."}</p>
          </Part>
        </>
      )}

      {a.kind === "rollback_to_plan" && a.status !== "voided" && (
        <Part title="What happened next">
          {approved ? (
            <ul className="list-disc space-y-0.5 pl-5">
              <li>The session went back to Plan mode, where the agent can only read and research.</li>
              <li>Credentials and connectors were taken away from the session.</li>
              <li>The agent forgot its work in Execution, except for the reason above.</li>
              <li>Files it had already changed in the workspace were kept.</li>
            </ul>
          ) : (
            <p>The session stayed in Execution mode and the agent carried on.</p>
          )}
        </Part>
      )}

      {paused && a.status !== "voided" && (
        <Part title="What happened next">
          <p>
            {approved
              ? "This one action was allowed without the safety check. Later actions were checked as usual."
              : "The action was not run. The agent was told it was refused and carried on."}
          </p>
        </Part>
      )}

      <Review review={p.review} subject={plan ? "plan" : schedule ? "schedule" : "request"} past />

      {record.read && (
        <Part title="What the agent had read before asking">
          <SourcesRead sources={record.read} empty="Nothing private or untrusted." />
        </Part>
      )}
    </div>
  )
}
