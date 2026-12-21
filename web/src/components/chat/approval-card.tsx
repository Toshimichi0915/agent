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
import { actionText, ADMIN_APPROVES, approvalTitle, requestOutcome, requestOutcomeText, requestSummary, triedText } from "@shared/wording"
import { Announced, CHOICE_GONE, limitText, useSwap } from "@/components/app-limits"
import { changeProblem, ChangeRequest, changesNothing, editsOf, proposedChange, resultingChange, withEdits } from "@/components/chat/change-request"
import { Markdown } from "@/components/chat/markdown"
import { AgentReason, HEADING, REQUEST_ICON, RequestDetails, Review, ScheduleFacts, SourcesRead } from "@/components/chat/request-details"
import { UpgradeButton } from "@/components/relay"
import { STOP_RUN } from "@/components/schedule-form"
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
import { confirm, setDraft, useDraft } from "@/lib/store"
import type { Approval, DecideApprovalBody, RequestOutcome, ServiceSpec, Session, SessionAccess, SessionContext, WebSiteSpec } from "@/lib/types"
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

function whoDecides(a: Approval, session: Session, actor: string, admins: string[]): string | null {
  const adminText = admins.length ? `a Workspace Admin (${admins.join(", ")})` : "a Workspace Admin"
  if (!a.canDecide)
    return `You can view this request but not decide it. It is waiting for ${session.currentActorUserId || session.initiatorUserId ? `${actor}, who is driving this session, or ` : ""}${adminText}.`
  if (!a.canApprove) return `Only ${adminText} can approve ${ADMIN_APPROVES[a.kind] ?? "this"}. You can still reject it.`
  return null
}

function SwapNotice({
  swap,
  id,
  canApprove,
  none,
  children,
}: {
  swap: NonNullable<ReturnType<typeof useSwap>>
  id: string
  canApprove: boolean
  none: string
  children: React.ReactNode
}) {
  return (
    <Callout tone="amber" title={limitText(swap)} action={<UpgradeButton url={swap.upgradeUrl} />}>
      <p>{children}</p>
      <Announced>{canApprove && swap.isGone && CHOICE_GONE}</Announced>
      {canApprove && swap.mine.length > 0 && (
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          <Label htmlFor={id} className="text-xs font-medium">
            App to turn off on swap:
          </Label>
          <NativeSelect
            id={id}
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
      {canApprove && swap.mine.length === 0 && <p className="mt-1.5 text-xs">You don't administer any of the active apps, so you can't swap one out. {none}</p>}
      {swap.mine.length > 0 && swap.others > 0 && (
        <p className="mt-1.5 text-xs">
          {swap.others} more active {swap.others === 1 ? "app is" : "apps are"} in workspaces you don't administer.
        </p>
      )}
    </Callout>
  )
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
  const [edits, setEdits] = React.useState<object>({})
  const [rejecting, setRejecting] = React.useState(false)
  const [reason, setReason] = React.useState("")
  const [busy, run] = useBusy()
  const askedChange = proposedChange(db, a)
  const change = withEdits(askedChange, edits)
  const turnsOn = !!change.site?.after.enabled && !change.site.before.enabled
  const swap = useSwap(db, a.kind === "web_site_register" || turnsOn, change.site?.id)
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
  const changing = a.kind.endsWith("_update")
  const { blocked: changeBlocked, fields: changeProblems = [] } = changing ? changeProblem(db, w, change) : {}
  const schedule = a.kind === "schedule_register" ? a.payload.schedule : undefined
  const promptBytes = new Blob([prompt]).size
  const script = schedule?.mode === "script"
  const promptProblem = !!schedule && !script && (!prompt.trim() || promptBytes > PLAN_LIMIT)
  const siteProblem = a.kind === "web_site_register" && (!site || !hostingOn(db) || hasProblems(specProblems(db, w, site)))
  const siteBlocked = a.kind === "web_site_register" && !!site && needsVerification(site, db.webHosting.relay)
  const newService = a.kind === "service_register" ? service : null
  const cantApprove = newService ? newServiceProblem(db, w) : changeBlocked
  const invalid = newService ? problemsOf(db, w, newService) : {}
  const serviceProblems = (Object.keys(SERVICE_FIELD_LABELS) as (keyof ServiceProblems)[])
    .filter((field) => invalid[field])
    .map((field) => SERVICE_FIELD_LABELS[field])
  const serviceProblem = a.kind === "service_register" && (!service || serviceProblems.length > 0)
  const toFix = newService ? serviceProblems : changeProblems
  const fix = toFix.length > 0 && `To approve this, fix the ${toFix.length === 1 ? "problem" : "problems"} under ${listAnd(toFix)} first.`
  const actor = userName(db, session.currentActorUserId ?? session.initiatorUserId)
  const note = whoDecides(a, session, actor, workspaceAdminNames(db, w))
  const blocked = plan ? startBlocked(db, w) : null
  const sources = readSources(accesses, session.workspaceRead, context)

  const decide = (body: DecideApprovalBody, done: string) =>
    run(async () => {
      let result = await send(decideApproval(a.id, body))
      if (!result.ok && result.code === "schedule_running") {
        if (!(await confirm({ ...STOP_RUN, confirmText: "Stop run and approve" }))) return
        result = await send(decideApproval(a.id, body, true))
      }
      if (!toastResult(result, done)) return
      setRejecting(false)
      root.current?.focus()
    })
  const approve = async (siteMode?: "swap" | "off") => {
    const swapSiteId = siteMode === "swap" ? swap?.chosen : undefined
    if (changing) {
      const result = resultingChange(change)
      const { site, service, schedule } = result
      if (site?.after.visibility === "public" && site.before.visibility !== "public" && !(await confirmPublic())) return
      return decide(
        { decision: "approve", ...(Object.keys(edits).length > 0 && { site: site?.after, service: service?.after, schedule: schedule?.after }), swapSiteId },
        changesNothing(result)
          ? "Approved. These were already the settings, so nothing changed."
          : swapSiteId
            ? "Approved and swapped. The app is starting."
            : "Approved. The change was made.",
      )
    }
    if (site?.visibility === "public" && !(await confirmPublic())) return
    await decide(
      {
        decision: "approve",
        ...(plan ? { planMd, credentialIds, mcpServerIds } : {}),
        ...(schedule ? { prompt: script ? "" : prompt } : {}),
        ...(site ? { site, siteEnabled: siteMode !== "off", swapSiteId } : {}),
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
            <ScheduleFacts schedule={schedule} pending />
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
              </div>
            )}
          </div>
          <div className="border-t px-4 py-3.5">
            <h3 className={HEADING}>What the agent read before asking</h3>
            <SourcesRead sources={sources} empty="Nothing private or untrusted." />
          </div>
        </>
      )}

      {changing && (
        <>
          <Review review={a.payload.review} subject="request" />
          {swap && (
            <div className="border-t px-4 py-3.5">
              <SwapNotice
                swap={swap}
                id={`${id}-swap`}
                canApprove={a.canApprove}
                none="Ask a Workspace Admin or System Admin to free a slot, or edit the settings below so that the app stays off."
              >
                This change turns the app on.
                {swap.mine.length > 0 && " Choose an active app to turn off in exchange, or edit the settings below so that it stays off."}
              </SwapNotice>
            </div>
          )}
          <ChangeRequest
            db={db}
            approval={a}
            w={w}
            asked={askedChange}
            change={change}
            onEdit={(after) => setEdits(editsOf(askedChange, { ...edits, ...after }))}
            fix={!!fix}
          />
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
              <SwapNotice
                swap={swap}
                id={`${id}-swap`}
                canApprove={a.canApprove}
                none="Save this app as turned off, or ask a Workspace Admin or System Admin to free a slot."
              >
                You can swap out an active app to publish this one immediately, or save it as turned off (draft) and publish it later.
              </SwapNotice>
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
          block={cantApprove ? { text: cantApprove } : null}
          title="This request can't be approved right now"
          id={`${id}-blocked`}
          className="mb-2"
        />
        <div aria-live="polite">
          {a.canApprove && !cantApprove && fix && (
            <p id={`${id}-problems`} className="mb-2 flex items-start gap-1.5 text-xs text-destructive">
              <TriangleAlertIcon className="mt-px size-3.5 shrink-0" aria-hidden /> {fix}
            </p>
          )}
        </div>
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
                {(changing || swap.mine.length > 0) && (
                  <Button
                    onClick={() => void approve("swap")}
                    disabled={busy || !a.canApprove || siteProblem || siteBlocked || !!fix || !!cantApprove || !swap.chosen}
                    aria-describedby={cantApprove ? `${id}-blocked` : fix ? `${id}-problems` : undefined}
                  >
                    <ArrowLeftRightIcon /> Approve &amp; swap
                  </Button>
                )}
                {!changing && (
                  <Button
                    variant={swap.mine.length > 0 ? "outline" : "default"}
                    onClick={() => void approve("off")}
                    disabled={busy || !a.canApprove || siteProblem}
                  >
                    <CheckIcon /> Approve as turned off
                  </Button>
                )}
              </>
            ) : (
              <Button
                variant={override ? "outline" : "default"}
                onClick={() => void approve()}
                disabled={
                  busy || !a.canApprove || planProblem || promptProblem || siteProblem || siteBlocked || serviceProblem || !!fix || !!cantApprove || !!blocked
                }
                aria-describedby={blocked || cantApprove ? `${id}-blocked` : fix ? `${id}-problems` : undefined}
              >
                <CheckIcon />{" "}
                {override
                  ? "Allow this once"
                  : plan
                    ? "Approve and start"
                    : changing
                      ? "Approve change"
                      : schedule
                        ? "Approve schedule"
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
