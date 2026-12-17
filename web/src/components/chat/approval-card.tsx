import { cn } from "cn"
import {
  BanIcon,
  BookOpenIcon,
  CalendarClockIcon,
  CheckIcon,
  CircleCheckIcon,
  CircleXIcon,
  ClipboardCheckIcon,
  ContainerIcon,
  FolderOpenIcon,
  GlobeIcon,
  InfoIcon,
  KeyRoundIcon,
  PlugIcon,
  ShieldAlertIcon,
  TriangleAlertIcon,
  Undo2Icon,
  XIcon,
} from "lucide-react"
import * as React from "react"

import { filledEnv, SERVICE_FIELD_LABELS, type ServiceProblems } from "@shared/services"
import { Markdown } from "@/components/chat/markdown"
import { ServiceFields } from "@/components/service-form"
import { ServiceDetails } from "@/components/services"
import { BlockedNotice, confirmAbort, envClashes, ModeBadge, ResourceChecklist, SignInOverlaps } from "@/components/sessions"
import { Callout, ConfBadge, IntegrityBadge, KindBadge, PiBadge, Pill, RowButton, toastResult } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import { confirmPublic, SiteFields } from "@/components/web"
import { useBusy } from "@/hooks/use-busy"
import { decideApproval } from "@/lib/actions"
import { CHECK_KIND_LABEL, checkSummary, triggerText, whenFound } from "@/lib/checks"
import { ACCESS_NOUN, CREDENTIAL_NOUN, listAnd, namesYouSee, plural, relTime } from "@/lib/format"
import { userName, workspaceAdminNames } from "@/lib/perms"
import { describeRule, nextRuns, NO_RUNS, ruleReadable, runTime, startText, type RuleSpec } from "@/lib/rrule"
import { newServiceProblem, problemsOf, serviceSpecOf } from "@/lib/services"
import { actionText, approvalTitle, SOURCE_LABEL, startBlocked, triedText, wasRead } from "@/lib/sessions"
import { loadedFromWorkspace } from "@/lib/skills"
import { setDraft, useDb, useDraft } from "@/lib/store"
import type {
  Approval,
  ApprovalKind,
  ApprovalReview,
  DecideApprovalBody,
  ScheduleSpec,
  ServiceSpec,
  Session,
  SessionAccess,
  SessionContext,
  WebSiteSpec,
} from "@/lib/types"
import { hasProblems, hostingOn, specOf, specProblems } from "@/lib/web"

const ICON: Record<ApprovalKind, typeof KeyRoundIcon> = {
  plan_to_execution: ClipboardCheckIcon,
  add_credential: KeyRoundIcon,
  add_mcp_server: PlugIcon,
  rollback_to_plan: Undo2Icon,
  schedule_register: CalendarClockIcon,
  web_site_register: GlobeIcon,
  service_register: ContainerIcon,
  classifier_override: ShieldAlertIcon,
}
const PLAN_LIMIT = 32 * 1024
const HEADING = "mb-2 text-xs font-semibold tracking-wide text-muted-foreground uppercase"

export function SourcesRead({
  accesses,
  workspaceRead,
  context,
  empty,
}: {
  accesses: SessionAccess[]
  workspaceRead: boolean
  context: SessionContext
  empty: string
}) {
  const notable = accesses.filter((a) => wasRead(a) && (a.confidentiality === "PRIVATE" || a.integrity === "TAINTED"))
  const auto = loadedFromWorkspace(context)
  const files = [...auto.read]
  const loaded = files.length + auto.listed.length + auto.skills > 0
  const toolRead = workspaceRead && (context.toolReads || !loaded)
  if (!notable.length && !toolRead && !loaded) return <p className="text-sm text-muted-foreground">{empty}</p>
  return (
    <ul className="space-y-1.5">
      {notable.map((a) => (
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
      {toolRead && (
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
                  files.length ? plural(files.length, "AGENTS.md file") : auto.listed.length ? `A list of ${plural(auto.listed.length, "AGENTS.md file")}` : "",
                  auto.skills ? plural(auto.skills, "workspace skill") : "",
                ]
                  .filter(Boolean)
                  .join(" and ")}
                . Expected in most workspaces, and not counted as the agent reading your files.
              </span>
            </summary>
            {files.length + auto.listed.length > 0 && (
              <ul className="mt-1.5 ml-1 space-y-0.5 font-mono text-xs text-muted-foreground">
                {(files.length ? files : auto.listed).map((path) => (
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

function Review({ review, subject }: { review: ApprovalReview | undefined; subject: string }) {
  if (!review) return null
  return (
    <div className="space-y-2 border-t px-4 py-3.5">
      <h3 className={HEADING}>Automatic review</h3>
      {review.taintedOrigin && (
        <Callout tone="rose" icon={<ShieldAlertIcon />} title="Started by a chat message from outside your team">
          Nobody you trust has typed into this session, so there is no trusted request to compare the {subject} with. Read every step before you approve.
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
          A second AI model read this {subject} and found nothing to flag. It can miss things, so still read it yourself.
        </p>
      )}
    </div>
  )
}

const MODE_NAME = { plan: "Plan", execution: "Execution", script: "Notify only" } as const
const repeats = (spec: RuleSpec) => `${describeRule(spec)}, starting ${startText(spec.dtstart)}`

function Currently({ value, next }: { value: string; next: string }) {
  if (value === next) return null
  return <span className="block text-xs font-normal break-words text-muted-foreground">Currently: {value}</span>
}

function AgentReason({ text }: { text: string | undefined }) {
  return (
    <div>
      <p className="mb-1 flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        The agent's reason <IntegrityBadge value="TAINTED" />
      </p>
      <p className="rounded-lg bg-muted/50 px-3 py-2 text-sm whitespace-pre-wrap">{text || "No reason given."}</p>
    </div>
  )
}

function outcome(a: Approval): string {
  if (a.status === "voided") return "No longer needed"
  if (a.kind === "classifier_override") return a.status === "approved" ? "Allowed once" : "Kept blocked"
  return a.status === "approved" ? "Approved" : "Rejected"
}

const APPROVES: Partial<Record<ApprovalKind, string>> = {
  schedule_register: "a schedule",
  web_site_register: "a web app",
  service_register: "a service",
}

function whoDecides(a: Approval, session: Session, actor: string, admins: string[]): string | null {
  const adminText = admins.length ? `a Workspace Admin (${admins.join(", ")})` : "a Workspace Admin"
  if (!a.canDecide)
    return `You can view this request but not decide it. It is waiting for ${session.currentActorUserId || session.initiatorUserId ? `${actor}, who is driving this session, or ` : ""}${adminText}.`
  if (!a.canApprove) return `Only ${adminText} can approve ${APPROVES[a.kind] ?? "this"}. You can still reject it.`
  return null
}

export function ApprovalCard({
  approval: a,
  session,
  accesses,
  context,
  waitingMessages,
}: {
  approval: Approval
  session: Session
  accesses: SessionAccess[]
  context: SessionContext
  waitingMessages: number
}) {
  const db = useDb()
  const id = React.useId()
  const root = React.useRef<HTMLElement>(null)
  const reasonInput = React.useRef<HTMLTextAreaElement>(null)
  const rejectButton = React.useRef<HTMLButtonElement>(null)
  const wasRejecting = React.useRef(false)
  const [planMd, setPlanMd] = useDraft(a.id, a.payload.planMd ?? "")
  const [credentialIds, setCredentialIds] = React.useState(a.payload.credentialIds ?? [])
  const [mcpServerIds, setMcpServerIds] = React.useState(a.payload.mcpServerIds ?? [])
  const [prompt, setPrompt] = React.useState(a.payload.schedule?.prompt ?? "")
  const [site, setSite] = React.useState<WebSiteSpec | null>(() => (a.payload.site ? specOf(a.payload.site) : null))
  const [service, setService] = React.useState<ServiceSpec | null>(() => (a.payload.service ? serviceSpecOf(a.payload.service) : null))
  const [rejecting, setRejecting] = React.useState(false)
  const [reason, setReason] = React.useState("")
  const [busy, run] = useBusy()
  const Icon = ICON[a.kind]
  const w = db.workspaces.find((x) => x.id === a.workspaceId)!

  React.useEffect(() => {
    if (a.status !== "pending") setDraft(a.id)
  }, [a.id, a.status])

  React.useEffect(() => {
    if (rejecting) reasonInput.current?.focus()
    else if (wasRejecting.current) rejectButton.current?.focus()
    wasRejecting.current = rejecting
  }, [rejecting])

  const heading = (
    <h2 id={`${id}-title`} className="text-sm font-semibold">
      {approvalTitle(a)}
    </h2>
  )

  if (a.status !== "pending") {
    const approved = a.status === "approved"
    return (
      <section
        ref={root}
        id={`${id}-card`}
        tabIndex={-1}
        aria-labelledby={`${id}-title`}
        className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-xl border bg-muted/30 px-3.5 py-2.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {approved ? (
          <CircleCheckIcon className="size-4 text-emerald-600 dark:text-emerald-400" aria-hidden />
        ) : a.status === "voided" ? (
          <BanIcon className="size-4 text-muted-foreground" aria-hidden />
        ) : (
          <CircleXIcon className="size-4 text-rose-600 dark:text-rose-400" aria-hidden />
        )}
        {heading}
        <span className="text-muted-foreground">
          · {outcome(a)}
          {a.decidedBy ? ` by ${userName(db, a.decidedBy)}` : ""}
          {a.decidedAt ? ` ${relTime(a.decidedAt)}` : ""}
        </span>
        {a.reason && a.kind !== "plan_to_execution" && <q className="w-full pl-6 text-[0.8125rem] text-muted-foreground">{a.reason}</q>}
      </section>
    )
  }

  const plan = a.kind === "plan_to_execution"
  const override = a.kind === "classifier_override"
  const requestedCredentials = db.credentials.filter((c) => a.payload.credentialIds?.includes(c.id))
  const requestedConnectors = db.mcpServers.filter((m) => a.payload.mcpServerIds?.includes(m.id))
  const credential = db.credentials.find((c) => c.id === a.payload.credentialId)
  const connector = db.mcpServers.find((m) => m.id === a.payload.mcpServerId)
  const unseen = (a.payload.credentialIds?.length ?? 0) + (a.payload.mcpServerIds?.length ?? 0) - requestedCredentials.length - requestedConnectors.length
  const planBytes = new Blob([planMd]).size
  const planProblem =
    plan && (planBytes > PLAN_LIMIT || !planMd.trim() || envClashes(requestedCredentials.filter((c) => credentialIds.includes(c.id))).length > 0)
  const schedule = a.payload.schedule
  const promptBytes = new Blob([prompt]).size
  const script = schedule?.mode === "script"
  const promptProblem = !!schedule && !script && (!prompt.trim() || promptBytes > PLAN_LIMIT)
  const changed = schedule?.scheduleId ? (db.schedules.find((x) => x.id === schedule.scheduleId) ?? null) : undefined
  const accessNames = (credentialIds: string[], mcpServerIds: string[], none = "No credentials or connectors") => {
    const names = [...db.credentials.filter((c) => credentialIds.includes(c.id)), ...db.mcpServers.filter((m) => mcpServerIds.includes(m.id))].map(
      (r) => r.name,
    )
    return namesYouSee(names, credentialIds.length + mcpServerIds.length, none, mcpServerIds.length ? ACCESS_NOUN : CREDENTIAL_NOUN)
  }
  const access = accessNames(a.payload.credentialIds ?? [], a.payload.mcpServerIds ?? [])
  const checkLine = (spec: ScheduleSpec) =>
    spec.checkKind === "none" ? CHECK_KIND_LABEL.none : `${CHECK_KIND_LABEL[spec.checkKind]}: ${checkSummary(db, spec)}`
  const siteProblem = a.kind === "web_site_register" && (!site || !hostingOn(db) || hasProblems(specProblems(db, w, site)))
  const serviceBlocked = service && newServiceProblem(db, w)
  const invalid = service ? problemsOf(db, w, service) : {}
  const serviceProblems = (Object.keys(SERVICE_FIELD_LABELS) as (keyof ServiceProblems)[])
    .filter((field) => invalid[field])
    .map((field) => SERVICE_FIELD_LABELS[field])
  const serviceProblem = a.kind === "service_register" && (!service || !!serviceBlocked || serviceProblems.length > 0)
  const actor = userName(db, session.currentActorUserId ?? session.initiatorUserId)
  const note = whoDecides(a, session, actor, workspaceAdminNames(db, w))
  const blocked = plan ? startBlocked(db, w) : null

  const decide = (body: DecideApprovalBody, done: string) =>
    run(async () => {
      if (!toastResult(await decideApproval(a.id, body), done)) return
      setRejecting(false)
      root.current?.focus()
    })
  const approve = async () => {
    if (site?.visibility === "public" && !(await confirmPublic())) return
    await decide(
      {
        decision: "approve",
        ...(plan ? { planMd, credentialIds, mcpServerIds } : {}),
        ...(schedule ? { prompt: script ? "" : prompt } : {}),
        ...(site ? { site } : {}),
        ...(service ? { service: { ...service, env: filledEnv(service.env) } } : {}),
      },
      override
        ? "Allowed once"
        : plan
          ? "Plan approved. The agent is starting."
          : site
            ? "Approved. The app is starting."
            : service
              ? "Approved. The service is starting."
              : "Approved",
    )
  }

  return (
    <section
      ref={root}
      id={`${id}-card`}
      tabIndex={-1}
      data-pending-approval
      aria-labelledby={`${id}-title`}
      className="overflow-hidden rounded-2xl border bg-card shadow-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <header className="flex flex-wrap items-center gap-x-2.5 gap-y-1 px-4 py-3">
        <span
          className={cn(
            "flex size-7 shrink-0 items-center justify-center rounded-lg",
            override ? "bg-rose-500/12 text-rose-700 dark:text-rose-300" : "bg-amber-500/15 text-amber-800 dark:text-amber-300",
          )}
        >
          <Icon className="size-4" aria-hidden />
        </span>
        {heading}
        <span className="text-xs text-muted-foreground">
          {override ? "Needs a decision" : a.requestedBy ? `The agent asks on behalf of ${userName(db, a.requestedBy)}` : "The agent asks"} ·{" "}
          {relTime(a.created)}
        </span>
      </header>

      {plan && (
        <>
          <Review review={a.payload.review} subject="plan" />
          <div className="border-t px-4 py-3.5">
            <Tabs defaultValue="preview">
              <div className="mb-2 flex items-center justify-between gap-2">
                <h3 className={cn(HEADING, "mb-0")}>Plan</h3>
                {a.canApprove && (
                  <TabsList>
                    <TabsTrigger value="preview">Preview</TabsTrigger>
                    <TabsTrigger value="edit">Edit</TabsTrigger>
                  </TabsList>
                )}
              </div>
              <TabsContent value="preview">
                <div className="max-h-96 overflow-y-auto rounded-lg border bg-background px-4 py-3">
                  {planMd.trim() ? <Markdown headingBase={3}>{planMd}</Markdown> : <p className="text-sm text-muted-foreground">The plan is empty.</p>}
                </div>
              </TabsContent>
              <TabsContent value="edit">
                <Label htmlFor={`${id}-plan`} className="sr-only">
                  Plan (Markdown)
                </Label>
                <Textarea
                  id={`${id}-plan`}
                  value={planMd}
                  onChange={(e) => setPlanMd(e.target.value)}
                  rows={14}
                  className="max-h-96 font-mono text-[0.8125rem]"
                  aria-invalid={planBytes > PLAN_LIMIT}
                  aria-describedby={`${id}-plan-note`}
                />
              </TabsContent>
            </Tabs>
            <p id={`${id}-plan-note`} className={cn("mt-1.5 text-xs text-muted-foreground", planBytes > PLAN_LIMIT && "text-destructive")}>
              {planBytes < 1024 ? "Under 1" : (planBytes / 1024).toFixed(1)} KB of 32 KB{planMd !== (a.payload.planMd ?? "") ? " · edited by you" : ""}. The
              agent starts Execution with only this plan; it won't remember the conversation so far.
            </p>
          </div>
          <div className="border-t px-4 py-3.5">
            <h3 className={HEADING}>Access this plan asks for</h3>
            {unseen > 0 && (
              <p className="mb-2 text-sm">
                {plural(unseen, "credential or connector", "credentials or connectors")} that you don't have access to see. Approving keeps them.
              </p>
            )}
            {requestedCredentials.length + requestedConnectors.length === 0 ? (
              unseen === 0 && <p className="text-sm text-muted-foreground">Nothing. The agent will work without credentials or connectors.</p>
            ) : (
              <>
                {a.canApprove && <p className="mb-2 text-xs text-muted-foreground">Untick anything you don't want this session to have.</p>}
                <ResourceChecklist
                  credentials={requestedCredentials}
                  connectors={requestedConnectors}
                  credentialIds={credentialIds}
                  mcpServerIds={mcpServerIds}
                  onChange={(c, m) => (setCredentialIds(c), setMcpServerIds(m))}
                  disabled={!a.canApprove}
                />
              </>
            )}
          </div>
          <div className="border-t px-4 py-3.5">
            <h3 className={HEADING}>What the agent read while planning</h3>
            <SourcesRead accesses={accesses} workspaceRead={session.workspaceRead} context={context} empty="Nothing private or untrusted." />
          </div>
        </>
      )}

      {(a.kind === "add_credential" || a.kind === "add_mcp_server") && (
        <div className="space-y-3 border-t px-4 py-3.5">
          <div className="rounded-lg border bg-background px-3 py-2.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <Icon className="size-4 text-muted-foreground" aria-hidden />
              <span className="font-mono text-sm font-medium">{credential?.name ?? connector?.name ?? "(not visible to you)"}</span>
              {credential && <KindBadge kind={credential.kind} />}
              {connector && <IntegrityBadge value={connector.integrity} />}
            </div>
            {(credential ?? connector)?.description && <p className="mt-1 text-sm text-muted-foreground">{(credential ?? connector)?.description}</p>}
            <p className="mt-1 font-mono text-xs break-all text-muted-foreground">
              {credential ? (credential.kind === "env" ? credential.env.map((e) => e.key).join(", ") : credential.targetDomains.join(", ")) : connector?.url}
            </p>
          </div>
          <AgentReason text={a.payload.reason} />
          <p className="text-xs text-muted-foreground">
            Approving lets this session use it for the rest of its work. From then on its risky actions get an automatic safety check before they run.
          </p>
        </div>
      )}

      {a.kind === "rollback_to_plan" && (
        <div className="space-y-3 border-t px-4 py-3.5">
          <AgentReason text={a.payload.reason} />
          <ul className="list-disc space-y-0.5 pl-5 text-[0.8125rem] text-muted-foreground">
            <li>The session goes back to Plan mode, where the agent can only read and research.</li>
            <li>Credentials and connectors are taken away from the session.</li>
            <li>The agent forgets its work in Execution, except for the reason above.</li>
            <li>Files it already changed in the workspace are kept.</li>
          </ul>
        </div>
      )}

      {schedule && (
        <>
          <Review review={a.payload.review} subject="schedule" />
          <div className="space-y-3 border-t px-4 py-3.5">
            {schedule.fromMode === "execution" && (
              <Callout tone="amber">
                The agent asked for this while already working in Execution mode, so no plan review came before it. Read the prompt carefully.
              </Callout>
            )}
            <div id={`${id}-gone`} role="status" className="empty:hidden">
              {changed === null && (
                <Callout tone="rose" title="The schedule this request would change has been deleted">
                  Reject the request; the agent can then ask for a new schedule.
                </Callout>
              )}
            </div>
            {changed && (
              <Callout title={`This changes the existing schedule “${changed.name}”`}>
                Approving replaces its settings with the ones below; “Currently” shows what it does today.
                {changed.enabled ? "" : " It is turned off and stays off."}
              </Callout>
            )}
            <dl className="grid gap-x-6 gap-y-1.5 text-sm sm:grid-cols-[auto_1fr]">
              <dt className="text-muted-foreground">Name</dt>
              <dd className="font-medium break-words">
                {schedule.name}
                {changed && <Currently value={changed.name} next={schedule.name} />}
              </dd>
              <dt className="text-muted-foreground">Check first</dt>
              <dd className="break-words">
                {checkLine(schedule)}
                {changed && <Currently value={checkLine(changed)} next={checkLine(schedule)} />}
              </dd>
              {schedule.checkKind !== "none" && (
                <>
                  <dt className="text-muted-foreground">When to act</dt>
                  <dd>
                    {triggerText(schedule)}
                    {changed && changed.checkKind !== "none" && <Currently value={triggerText(changed)} next={triggerText(schedule)} />}
                  </dd>
                </>
              )}
              {schedule.checkKind === "command" && (
                <>
                  <dt className="text-muted-foreground">Command uses</dt>
                  <dd>
                    {accessNames(schedule.checkCredentialIds, [], "No credentials")}
                    <div className="mt-1.5 space-y-1.5 empty:hidden">
                      <SignInOverlaps credentials={db.credentials.filter((c) => schedule.checkCredentialIds.includes(c.id))} />
                    </div>
                    {changed && (
                      <Currently
                        value={accessNames(changed.checkCredentialIds, [], "No credentials")}
                        next={accessNames(schedule.checkCredentialIds, [], "No credentials")}
                      />
                    )}
                  </dd>
                </>
              )}
              <dt className="text-muted-foreground">{schedule.checkKind === "none" ? "Each run starts in" : whenFound(schedule.checkKind)}</dt>
              <dd>
                <ModeBadge mode={schedule.mode} />
                {changed && <Currently value={MODE_NAME[changed.mode]} next={MODE_NAME[schedule.mode]} />}
              </dd>
              <dt className="text-muted-foreground">Repeats</dt>
              <dd>
                {repeats(schedule)}
                {changed && <Currently value={repeats(changed)} next={repeats(schedule)} />}
              </dd>
              <dt className="text-muted-foreground">{schedule.checkKind === "none" ? "Next runs" : "Next checks"}</dt>
              <dd>
                {nextRuns(schedule, 5)
                  .map((run) => runTime(run, schedule.tzid))
                  .join(" · ") || (ruleReadable(schedule) ? NO_RUNS : "None")}
              </dd>
              {!script && (
                <>
                  <dt className="text-muted-foreground">Time limit</dt>
                  <dd>
                    {schedule.maxRuntimeMin} minutes per run
                    {changed && <Currently value={`${changed.maxRuntimeMin} minutes per run`} next={`${schedule.maxRuntimeMin} minutes per run`} />}
                  </dd>
                  <dt className="text-muted-foreground">Access</dt>
                  <dd>
                    {access}
                    <div className="mt-1.5 space-y-1.5 empty:hidden">
                      <SignInOverlaps credentials={db.credentials.filter((c) => schedule.credentialIds.includes(c.id))} />
                    </div>
                    {changed && <Currently value={accessNames(changed.credentialIds, changed.mcpServerIds)} next={access} />}
                  </dd>
                </>
              )}
            </dl>
            {script ? (
              <p className="text-sm text-muted-foreground">
                Notify only: the AI never runs. {whenFound(schedule.checkKind)}, the Workspace Admins get a notification.
              </p>
            ) : (
              <div className="space-y-1.5">
                <Label htmlFor={`${id}-prompt`}>What each run is told to do</Label>
                <Textarea
                  id={`${id}-prompt`}
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  rows={5}
                  readOnly={!a.canApprove}
                  aria-invalid={promptProblem}
                  aria-describedby={`${id}-prompt-note`}
                />
                <p id={`${id}-prompt-note`} className={cn("text-xs text-muted-foreground", promptProblem && "text-destructive")}>
                  {promptBytes < 1024 ? "Under 1" : (promptBytes / 1024).toFixed(1)} KB of 32 KB.{" "}
                  {!prompt.trim()
                    ? "Write what each run should do."
                    : promptBytes > PLAN_LIMIT
                      ? "Shorten it."
                      : `Runs happen on their own, with nobody watching.${a.canApprove ? " You can edit this text before approving." : ""}`}
                </p>
                {changed && changed.prompt !== prompt && (
                  <details className="text-sm">
                    <summary className="cursor-pointer text-xs text-muted-foreground">What each run is told today</summary>
                    <p className="mt-1.5 max-h-60 overflow-y-auto rounded-lg bg-muted/50 px-3 py-2 whitespace-pre-wrap">{changed.prompt}</p>
                  </details>
                )}
              </div>
            )}
          </div>
          <div className="border-t px-4 py-3.5">
            <h3 className={HEADING}>What the agent read before asking</h3>
            <SourcesRead accesses={accesses} workspaceRead={session.workspaceRead} context={context} empty="Nothing private or untrusted." />
          </div>
        </>
      )}

      {a.kind === "web_site_register" && site && (
        <>
          <Review review={a.payload.review} subject="request" />
          <div className="space-y-5 border-t px-4 py-3.5">
            <p className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              Asked from a session in <ModeBadge mode={a.payload.site?.fromMode ?? session.mode} plain /> mode.
            </p>
            <AgentReason text={a.payload.reason} />
            {!hostingOn(db) && <Callout tone="amber">Web hosting is turned off on this hortus server, so this request can't be approved.</Callout>}
            <p className="text-xs text-muted-foreground">
              Check what the app will run and who can open it.
              {a.canApprove ? " You can change the settings before approving, and remove credentials the agent asked for." : ""} Approving starts the app right
              away.
            </p>
            <SiteFields w={w} value={site} onChange={setSite} idPrefix={`${id}-site`} disabled={!a.canApprove} offered={a.payload.site?.credentialIds ?? []} />
          </div>
          <div className="border-t px-4 py-3.5">
            <h3 className={HEADING}>What the agent read before asking</h3>
            <SourcesRead accesses={accesses} workspaceRead={session.workspaceRead} context={context} empty="Nothing private or untrusted." />
          </div>
        </>
      )}

      {a.kind === "service_register" && service && (
        <>
          <Review review={a.payload.review} subject="request" />
          <div className="space-y-5 border-t px-4 py-3.5">
            <p className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              Asked from a session in <ModeBadge mode={a.payload.service?.fromMode ?? session.mode} plain /> mode.
            </p>
            <AgentReason text={a.payload.reason} />
            <p className="text-xs text-muted-foreground">
              Check which image it runs and what it stores.{a.canApprove ? " You can change any setting before approving." : ""} Approving downloads the image
              and starts the service right away; it keeps running after this session ends.
            </p>
            {a.canApprove ? (
              <ServiceFields w={w} value={service} onChange={setService} idPrefix={`${id}-service`} review />
            ) : (
              <ServiceDetails service={service} />
            )}
          </div>
          <div className="border-t px-4 py-3.5">
            <h3 className={HEADING}>What the agent read before asking</h3>
            <SourcesRead accesses={accesses} workspaceRead={session.workspaceRead} context={context} empty="Nothing private or untrusted." />
          </div>
        </>
      )}

      {override && (
        <div className="space-y-3 border-t px-4 py-3.5">
          <p className="text-sm">
            The automatic safety check blocked several of the agent's actions in a row, so the session is paused until a person decides. This is what the agent
            last tried to do:
          </p>
          <div>
            <p className="mb-1 text-xs font-medium break-all text-muted-foreground">
              {a.payload.toolName === "Bash" ? "Command" : triedText(a.payload.toolName ?? "", a.payload.args)}
            </p>
            <pre tabIndex={0} className="max-h-60 overflow-auto rounded-lg bg-muted px-3 py-2 font-mono text-xs leading-relaxed break-all whitespace-pre-wrap">
              {actionText(a.payload.toolName ?? "", a.payload.args)}
            </pre>
          </div>
          <div>
            <p className="mb-1 text-xs font-medium text-muted-foreground">Why it was blocked</p>
            <p className="rounded-lg border border-rose-600/25 bg-rose-500/8 px-3 py-2 text-sm whitespace-pre-wrap">
              {a.payload.reason || "The safety check gave no reason."}
            </p>
          </div>
          <p className="text-xs text-muted-foreground">
            “Allow this once” runs only this one action without the check. “Keep it blocked and continue” tells the agent it was refused, and the agent carries
            on.
          </p>
        </div>
      )}

      <footer className="border-t bg-muted/30 px-4 py-3">
        <BlockedNotice block={blocked} title="The plan can't be approved right now" id={`${id}-blocked`} className="mb-2" />
        {note && (
          <p className="mb-2 flex items-start gap-1.5 text-xs text-muted-foreground">
            <InfoIcon className="mt-px size-3.5 shrink-0" aria-hidden /> {note}
          </p>
        )}
        <BlockedNotice
          block={serviceBlocked ? { text: serviceBlocked } : null}
          title="This request can't be approved right now"
          id={`${id}-blocked`}
          className="mb-2"
        />
        {a.canApprove && !serviceBlocked && serviceProblems.length > 0 && (
          <p id={`${id}-problems`} className="mb-2 flex items-start gap-1.5 text-xs text-destructive">
            <TriangleAlertIcon className="mt-px size-3.5 shrink-0" aria-hidden /> To approve this, fix the{" "}
            {serviceProblems.length === 1 ? "problem" : "problems"} under {listAnd(serviceProblems)} first.
          </p>
        )}
        {rejecting ? (
          <form
            className="space-y-2"
            onKeyDown={(e) => e.key === "Escape" && !e.nativeEvent.isComposing && setRejecting(false)}
            onSubmit={(e) => {
              e.preventDefault()
              void decide({ decision: "reject", reason: reason.trim() || undefined }, plan ? "Sent back to the agent" : "Rejected")
            }}
          >
            <Label htmlFor={`${id}-reason`}>{plan ? "What should change?" : "Reason (optional)"}</Label>
            <Textarea
              ref={reasonInput}
              id={`${id}-reason`}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              rows={2}
              required={plan}
              placeholder={plan ? "For example: don't touch the public API; add a migration step instead." : "The agent will see this."}
            />
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" variant="ghost" onClick={() => setRejecting(false)}>
                Cancel
              </Button>
              <Button type="submit" variant="outline" disabled={busy || (plan && !reason.trim())}>
                <XIcon /> {plan ? "Send back to the agent" : "Reject request"}
              </Button>
            </div>
          </form>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant={override ? "outline" : "default"}
              onClick={() => void approve()}
              disabled={busy || !a.canApprove || planProblem || promptProblem || siteProblem || serviceProblem || changed === null || !!blocked}
              aria-describedby={
                blocked || serviceBlocked ? `${id}-blocked` : changed === null ? `${id}-gone` : serviceProblems.length ? `${id}-problems` : undefined
              }
            >
              <CheckIcon />{" "}
              {override
                ? "Allow this once"
                : plan
                  ? "Approve and start"
                  : schedule
                    ? schedule.scheduleId
                      ? "Approve change"
                      : "Approve schedule"
                    : site
                      ? "Approve and start app"
                      : service
                        ? "Approve and start service"
                        : "Approve"}
            </Button>
            {override ? (
              <Button onClick={() => void decide({ decision: "reject" }, "Kept blocked. The agent continues.")} disabled={busy || !a.canDecide}>
                <XIcon /> Keep it blocked and continue
              </Button>
            ) : (
              <Button ref={rejectButton} variant="outline" onClick={() => setRejecting(true)} disabled={busy || !a.canDecide}>
                <XIcon /> {plan ? "Request changes" : "Reject"}
              </Button>
            )}
            <RowButton
              heir={`${id}-card`}
              variant="ghost"
              className="ml-auto text-muted-foreground hover:text-destructive"
              onClick={() => void confirmAbort(session, waitingMessages)}
            >
              <BanIcon /> {session.isScheduled ? "Abort run" : "Abort session"}
            </RowButton>
          </div>
        )}
      </footer>
    </section>
  )
}
