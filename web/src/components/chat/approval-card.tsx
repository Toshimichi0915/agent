import { cn } from "cn"
import {
  ArrowLeftRightIcon,
  BanIcon,
  CheckIcon,
  ChevronRightIcon,
  CircleCheckIcon,
  CircleXIcon,
  InfoIcon,
  PencilLineIcon,
  TriangleAlertIcon,
  XIcon,
} from "lucide-react"
import * as React from "react"

import { filledEnv, SERVICE_FIELD_LABELS, serviceSpecOf, type ServiceProblems } from "@shared/services"
import { readSources } from "@shared/sources"
import { actionText, approvalTitle, requestOutcome, requestOutcomeText, requestSummary, triedText } from "@shared/wording"
import { Announced, CHOICE_GONE, limitText, useSwap } from "@/components/app-limits"
import { Markdown } from "@/components/chat/markdown"
import { AgentReason, HEADING, REQUEST_ICON, RequestDetails, Review, ScheduleFacts, SourcesRead } from "@/components/chat/request-details"
import { UpgradeButton } from "@/components/relay"
import { ServiceFields } from "@/components/service-form"
import { ServiceDetails } from "@/components/services"
import { BlockedNotice, confirmAbort, envClashes, ModeBadge, ResourceChecklist } from "@/components/sessions"
import { Callout, IntegrityBadge, KindBadge, RowButton, toastResult } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { Label } from "@/components/ui/label"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import { confirmPublic, SiteFields } from "@/components/web"
import { useBusy } from "@/hooks/use-busy"
import { useDbUntilSent } from "@/hooks/use-db-until-sent"
import { decideApproval } from "@/lib/actions"
import { whenFound } from "@/lib/checks"
import { fullTime, listAnd, plural, relTime } from "@/lib/format"
import { userName, workspaceAdminNames } from "@/lib/perms"
import { needsVerification } from "@/lib/relay"
import { newServiceProblem, problemsOf } from "@/lib/services"
import { startBlocked } from "@/lib/sessions"
import { setDraft, useDraft } from "@/lib/store"
import type { Approval, ApprovalKind, DecideApprovalBody, RequestOutcome, ServiceSpec, Session, SessionAccess, SessionContext, WebSiteSpec } from "@/lib/types"
import { hasProblems, hostingOn, specOf, specProblems } from "@/lib/web"

const PLAN_LIMIT = 32 * 1024

export function OutcomeIcon({ outcome }: { outcome: RequestOutcome }) {
  if (outcome === "changes_requested") return <PencilLineIcon className="size-4 shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
  if (outcome === "approved") return <CircleCheckIcon className="size-4 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden />
  if (outcome === "rejected") return <CircleXIcon className="size-4 shrink-0 text-rose-600 dark:text-rose-400" aria-hidden />
  return <BanIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
}

function DecidedRequest({ approval: a, isScheduled, titleId, reveal }: { approval: Approval; isScheduled: boolean; titleId: string; reveal: boolean }) {
  const [open, setOpen] = React.useState(reveal)
  const [wasRevealed, setWasRevealed] = React.useState(reveal)
  if (reveal !== wasRevealed) {
    setWasRevealed(reveal)
    if (reveal) setOpen(true)
  }
  const summary = requestSummary(a)
  return (
    <Collapsible open={open} onOpenChange={setOpen}>
      <h2>
        <CollapsibleTrigger
          aria-labelledby={`${titleId} ${titleId}-outcome`}
          aria-describedby={`${titleId}-more`}
          className="group/request flex w-full min-w-0 items-start gap-2 rounded-xl px-3.5 py-2.5 text-left outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="mt-0.5">
            <OutcomeIcon outcome={requestOutcome(a)} />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block">
              <span id={titleId} className="font-semibold">
                {approvalTitle(a)}
              </span>
              <span id={`${titleId}-outcome`} className="font-normal text-muted-foreground">
                {" "}
                · {requestOutcomeText(a)}
                {a.decidedBy ? ` by ${a.usernames[a.decidedBy]}` : ""}
                {a.decidedAt && (
                  <>
                    {" "}
                    <span className="whitespace-nowrap" title={fullTime(a.decidedAt)}>
                      {relTime(a.decidedAt)}
                    </span>
                  </>
                )}
              </span>
            </span>
            <span id={`${titleId}-more`} className="text-[0.8125rem] font-normal text-muted-foreground">
              {!open && summary && <span className="block truncate">{summary}</span>}
              {!open && a.reason && a.kind !== "plan_to_execution" && (
                <span className="block truncate">
                  {a.decidedBy ? a.usernames[a.decidedBy] : "Reason"}: <q>{a.reason}</q>
                </span>
              )}
            </span>
          </span>
          <ChevronRightIcon
            className="mt-0.5 size-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]/request:rotate-90"
            aria-hidden
          />
        </CollapsibleTrigger>
      </h2>
      <CollapsibleContent>
        <RequestDetails approval={a} isScheduled={isScheduled} />
      </CollapsibleContent>
    </Collapsible>
  )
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
  reveal,
}: {
  approval: Approval
  session: Session
  accesses: SessionAccess[]
  context: SessionContext
  waitingMessages: number
  reveal: boolean
}) {
  const [db, send] = useDbUntilSent()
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
  const swap = useSwap(db, a.kind === "web_site_register")
  const Icon = REQUEST_ICON[a.kind]
  const w = db.workspaces.find((x) => x.id === a.workspaceId)!

  React.useEffect(() => {
    if (a.status !== "pending") setDraft(a.id)
  }, [a.id, a.status])

  React.useEffect(() => {
    if (rejecting) reasonInput.current?.focus()
    else if (wasRejecting.current) rejectButton.current?.focus()
    wasRejecting.current = rejecting
  }, [rejecting])

  if (a.status !== "pending")
    return (
      <section
        ref={root}
        id={`${id}-card`}
        data-request={a.id}
        tabIndex={-1}
        aria-labelledby={`${id}-title`}
        className="scroll-mt-4 overflow-hidden rounded-xl border bg-muted/30 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <DecidedRequest approval={a} isScheduled={session.isScheduled} titleId={`${id}-title`} reveal={reveal} />
      </section>
    )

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
  const siteProblem = a.kind === "web_site_register" && (!site || !hostingOn(db) || hasProblems(specProblems(db, w, site)))
  const siteBlocked = !!site && needsVerification(site, db.webHosting.relay)
  const serviceBlocked = service && newServiceProblem(db, w)
  const invalid = service ? problemsOf(db, w, service) : {}
  const serviceProblems = (Object.keys(SERVICE_FIELD_LABELS) as (keyof ServiceProblems)[])
    .filter((field) => invalid[field])
    .map((field) => SERVICE_FIELD_LABELS[field])
  const serviceProblem = a.kind === "service_register" && (!service || !!serviceBlocked || serviceProblems.length > 0)
  const actor = userName(db, session.currentActorUserId ?? session.initiatorUserId)
  const note = whoDecides(a, session, actor, workspaceAdminNames(db, w))
  const blocked = plan ? startBlocked(db, w) : null
  const sources = readSources(accesses, session.workspaceRead, context)

  const decide = (body: DecideApprovalBody, done: string) =>
    run(async () => {
      if (!toastResult(await send(decideApproval(a.id, body)), done)) return
      setRejecting(false)
      root.current?.focus()
    })
  const approve = async (siteMode?: "swap" | "off") => {
    if (site?.visibility === "public" && !(await confirmPublic())) return
    await decide(
      {
        decision: "approve",
        ...(plan ? { planMd, credentialIds, mcpServerIds } : {}),
        ...(schedule ? { prompt: script ? "" : prompt } : {}),
        ...(site ? { site, siteEnabled: siteMode !== "off", swapSiteId: siteMode === "swap" ? swap?.chosen : undefined } : {}),
        ...(service ? { service: { ...service, env: filledEnv(service.env) } } : {}),
      },
      override
        ? "Allowed once"
        : plan
          ? "Plan approved. The agent is starting."
          : site
            ? siteMode === "off"
              ? "Approved and saved as turned off."
              : siteMode === "swap"
                ? "Approved and swapped. The app is starting."
                : "Approved. The app is starting."
            : service
              ? "Approved. The service is starting."
              : "Approved",
    )
  }

  return (
    <section
      ref={root}
      id={`${id}-card`}
      data-request={a.id}
      tabIndex={-1}
      data-pending-approval
      aria-labelledby={`${id}-title`}
      className="scroll-mt-4 overflow-hidden rounded-2xl border bg-card shadow-sm outline-none focus-visible:ring-2 focus-visible:ring-ring"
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
        <h2 id={`${id}-title`} className="text-sm font-semibold">
          {approvalTitle(a)}
        </h2>
        <span className="text-xs text-muted-foreground">
          {override ? "Needs a decision" : a.requestedBy ? `The agent asks on behalf of ${a.usernames[a.requestedBy]}` : "The agent asks"} ·{" "}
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
            <SourcesRead sources={sources} empty="Nothing private or untrusted." />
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
            <ScheduleFacts schedule={schedule} changed={changed} pending />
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
            <SourcesRead sources={sources} empty="Nothing private or untrusted." />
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
            {swap && (
              <Callout tone="amber" title={limitText(swap)} action={<UpgradeButton url={swap.upgradeUrl} />}>
                <p>You can swap out an active app to publish this one immediately, or save it as turned off (draft) and publish it later.</p>
                <Announced>{a.canApprove && swap.isGone && CHOICE_GONE}</Announced>
                {a.canApprove && swap.mine.length > 0 && (
                  <div className="mt-2.5 flex flex-wrap items-center gap-2">
                    <Label htmlFor={`${id}-swap`} className="text-xs font-medium">
                      App to turn off on swap:
                    </Label>
                    <NativeSelect
                      id={`${id}-swap`}
                      size="sm"
                      className="w-full sm:w-72 [&>select]:bg-background"
                      value={swap.chosen ?? ""}
                      onChange={(e) => swap.choose(e.target.value)}
                    >
                      {!swap.chosen && (
                        <NativeSelectOption value="" disabled>
                          Choose an app
                        </NativeSelectOption>
                      )}
                      {swap.mine.map((app) => (
                        <NativeSelectOption key={app.id} value={app.id}>
                          {app.name} ({app.workspace}
                          {app.pauses && ` · pauses ${app.pauses}`})
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </div>
                )}
                {a.canApprove && swap.mine.length === 0 && (
                  <p className="mt-1.5 text-xs">
                    You don't administer any of the active apps, so you can't swap one out. Save this app as turned off, or ask a Workspace Admin or System
                    Admin to free a slot.
                  </p>
                )}
                {swap.mine.length > 0 && swap.others > 0 && (
                  <p className="mt-1.5 text-xs">
                    {swap.others} more active {swap.others === 1 ? "app is" : "apps are"} in workspaces you don't administer.
                  </p>
                )}
              </Callout>
            )}
            <p className="text-xs text-muted-foreground">
              Check what the app will run and who can open it.
              {a.canApprove ? " You can change the settings before approving, and remove credentials the agent asked for." : ""}
              {!swap && " Approving starts the app right away."}
            </p>
            <SiteFields
              db={db}
              w={w}
              value={site}
              onChange={setSite}
              idPrefix={`${id}-site`}
              disabled={!a.canApprove}

              offered={a.payload.site?.credentialIds ?? []}
            />
          </div>
          <div className="border-t px-4 py-3.5">
            <h3 className={HEADING}>What the agent read before asking</h3>
            <SourcesRead sources={sources} empty="Nothing private or untrusted." />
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
            <SourcesRead sources={sources} empty="Nothing private or untrusted." />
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
            {swap ? (
              <>
                {swap.mine.length > 0 && (
                  <Button onClick={() => void approve("swap")} disabled={busy || !a.canApprove || siteProblem || siteBlocked || !swap.chosen}>
                    <ArrowLeftRightIcon /> Approve &amp; swap
                  </Button>
                )}
                <Button
                  variant={swap.mine.length > 0 ? "outline" : "default"}
                  onClick={() => void approve("off")}
                  disabled={busy || !a.canApprove || siteProblem}
                >
                  <CheckIcon /> Approve as turned off
                </Button>
              </>
            ) : (
              <Button
                variant={override ? "outline" : "default"}
                onClick={() => void approve()}
                disabled={
                  busy || !a.canApprove || planProblem || promptProblem || siteProblem || siteBlocked || serviceProblem || changed === null || !!blocked
                }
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
            )}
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
