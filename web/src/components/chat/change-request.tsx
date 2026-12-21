import { PencilLineIcon } from "lucide-react"
import * as React from "react"

import { changedKeys, pick, proposedSettings } from "@shared/changes"
import { filledEnv, SERVICE_FIELD_LABELS, serviceHost, type ServiceProblems } from "@shared/services"
import { serviceErrorText } from "@shared/wording"
import { AgentReason, ScheduleSignIns } from "@/components/chat/request-details"
import { FormDialog, useEdit } from "@/components/editors"
import { ScheduleForm } from "@/components/schedule-form"
import { ServiceFields } from "@/components/service-form"
import { ModeBadge } from "@/components/sessions"
import { SettingChanges, SettingList } from "@/components/setting-list"
import { Callout, Disclosure } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { SiteFields } from "@/components/web"
import { listAnd } from "@/lib/format"
import { isDomainOn, needsVerification } from "@/lib/relay"
import { problemsOf, servicesOn } from "@/lib/services"
import { nextRunsRow, scheduleRows, serviceRows, siteRows, UNSEEN_ACCESS, UNSEEN_CREDENTIAL, withSwitch, type SettingRow } from "@/lib/setting-rows"
import type { Approval, ID, ScheduleSpec, ServiceSpec, Settings, Snapshot, WebSiteSpec, Workspace } from "@/lib/types"
import { hostingOn, SITE_FIELD_LABELS, specProblems, type SpecProblems } from "@/lib/web"

type Comparison<S> = { id: ID; before: Settings<S>; after: Settings<S> }
export type Change = { site?: Comparison<WebSiteSpec>; service?: Comparison<ServiceSpec>; schedule?: Comparison<ScheduleSpec> }

const EDIT = "Edit settings before approving"

function proposed<S extends object>(
  proposal: (S & { enabled?: boolean; target?: { id: ID; before?: Settings<S> } }) | undefined,
  live: (S & { id: ID; enabled: boolean })[],
): Comparison<S> | undefined {
  const target = proposal?.target
  if (!target?.before) return undefined
  const current: Settings<S> = live.find((item) => item.id === target.id) ?? target.before
  const before = pick(current, Object.keys(target.before) as (keyof Settings<S>)[])
  return { id: target.id, before, after: proposedSettings(before, proposal as Settings<S>) }
}

export const proposedChange = (db: Snapshot, { payload: p }: Approval): Change => ({
  site: proposed(p.site, db.webSites),
  service: proposed(p.service, db.services),
  schedule: proposed(p.schedule, db.schedules),
})

export const withEdits = ({ site, service, schedule }: Change, edits: object): Change => ({
  site: site && { ...site, after: { ...site.after, ...edits } },
  service: service && { ...service, after: { ...service.after, ...edits } },
  schedule: schedule && { ...schedule, after: { ...schedule.after, ...edits } },
})

export function editsOf({ site, service, schedule }: Change, edits: object): object {
  const asked: Record<string, unknown> = { ...(site ?? service ?? schedule)?.after }
  return Object.fromEntries(Object.entries(edits).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(asked[key])))
}

export const resultingChange = ({ site, service, schedule }: Change): Change => ({
  site: site && { ...site, after: { ...site.after, subdomain: site.after.subdomain.trim().toLowerCase() || site.before.subdomain } },
  service: service && { ...service, after: { ...service.after, env: filledEnv(service.after.env) } },
  schedule,
})

export const changesNothing = ({ site, service, schedule }: Change) =>
  [site, service, schedule].every((of) => !of || !changedKeys<object>(of.before, of.after).length)

const switchedOff = <S extends object>({ before, after }: Comparison<S>) => (before.enabled && !after.enabled ? before : undefined)

export function changeProblem(db: Snapshot, w: Workspace, { site, service }: Change): { blocked?: string; fields?: string[] } {
  if (site) {
    if (!hostingOn(db)) return { blocked: "Web hosting is turned off on this hortus server." }
    const problems = Object.keys(specProblems(db, w, site.after, site.id)) as (keyof SpecProblems)[]
    const unverified = site.after.enabled && needsVerification(site.after, db.webHosting.relay)
    return { fields: [...problems.map((field) => SITE_FIELD_LABELS[field]), ...(unverified ? ["Who can open it"] : [])] }
  }
  if (service) {
    if (!servicesOn(db)) return { blocked: serviceErrorText("services_off") }
    const problems = Object.keys(problemsOf(db, w, service.after, service.id, switchedOff(service))) as (keyof ServiceProblems)[]
    return { fields: problems.map((field) => SERVICE_FIELD_LABELS[field]) }
  }
  return {}
}

const changesAny = <S extends object>({ before, after }: Comparison<S>, keys: (keyof S)[]) =>
  changedKeys(before, after).some((key) => keys.includes(key as keyof S))
const turnedOn = <S extends object>({ before, after }: Comparison<S>) => after.enabled && !before.enabled
const gained = (before: ID[], after: ID[]) => after.filter((id) => !before.includes(id))

function siteWarnings(site: Comparison<WebSiteSpec>, domain: string | null, customDomain: string | null | undefined, names: (ids: ID[]) => string): string[] {
  const { before, after } = site
  const added = gained(before.credentialIds, after.credentialIds)
  const isPublic = after.visibility === "public"
  return [
    ...(isPublic && (before.visibility !== "public" || turnedOn(site))
      ? [
          `Anyone on the internet will be able to open this app${after.enabled ? "" : " once it's turned on"}.${after.credentialIds.length ? ` It uses ${names(after.credentialIds)}.` : ""}`,
        ]
      : isPublic && added.length
        ? [`Anyone on the internet can open this app, and it would now also use ${names(added)}.`]
        : []),
    ...(after.subdomain !== before.subdomain ? [`Links to ${[before.subdomain, domain].filter(Boolean).join(".")} stop working.`] : []),
    ...(before.enabled && !after.enabled ? ["The app stops, and its address shows “not found” until it's turned on again."] : []),
    ...(customDomain && before.enabled && !(after.enabled && isPublic)
      ? [`Its custom domain ${customDomain} pauses until the app is ${after.enabled ? "public" : isPublic ? "turned on" : "turned on and public"} again.`]
      : []),
    ...(before.enabled && after.enabled && changesAny(site, ["command", "port", "cwd", "credentialIds"]) ? ["The app restarts if it is running."] : []),
  ]
}

const LOST_WITHOUT_VOLUME = "It has no volume, so what it stores now is lost."
const NEEDS_NO_RESTART = ["enabled", "registryCredentialId"]

function serviceWarnings({ before, after }: Comparison<ServiceSpec>): string[] {
  const lost = before.mounts.length ? "" : ` ${LOST_WITHOUT_VOLUME}`
  const restarts = before.enabled && after.enabled && changedKeys(before, after).some((key) => !NEEDS_NO_RESTART.includes(key))
  return [
    ...(after.name !== before.name ? [`${serviceHost(before.name)} stops working. Anything that connects to it needs the new address.`] : []),
    ...(before.enabled && !after.enabled ? [`The service stops, and apps that use it can't connect until it's turned on again.${lost}`] : []),
    ...(restarts ? [`The service restarts if it is running.${lost}`] : []),
    ...(before.mounts.length && !after.mounts.length
      ? ["Without a volume, what the service stores from now on is lost whenever it restarts. The data in the detached volumes is kept."]
      : []),
  ]
}

function scheduleWarnings(schedule: Comparison<ScheduleSpec>, names: (ids: ID[]) => string): string[] {
  const { before, after } = schedule
  const forRuns = gained([...before.credentialIds, ...before.mcpServerIds], [...after.credentialIds, ...after.mcpServerIds])
  const forCheck = gained(before.checkCredentialIds, after.checkCredentialIds)
  return [
    ...(after.mode === "execution" && (before.mode !== "execution" || turnedOn(schedule))
      ? [`${after.enabled ? "Each" : "Once it's turned on, each"} run will act right away, and no person reviews it first.`]
      : []),
    ...(forRuns.length ? [`Each run will also be able to use ${names(forRuns)}.`] : []),
    ...(forCheck.length ? [`The check's command will also be able to use ${names(forCheck)}.`] : []),
  ]
}

function Turn({ id, value, onChange }: { id: string; value: boolean; onChange: (enabled: boolean) => void }) {
  return (
    <div className="flex items-center justify-between gap-4 rounded-lg border px-3 py-2.5 text-sm">
      <label htmlFor={id} className="font-medium">
        Turned on
      </label>
      <Switch id={id} checked={value} onCheckedChange={onChange} />
    </div>
  )
}

export function ChangeRequest({
  db,
  approval: a,
  w,
  asked,
  change,
  onEdit,
  fix,
}: {
  db: Snapshot
  approval: Approval
  w: Workspace
  asked: Change
  change: Change
  onEdit: (after: object) => void
  fix: boolean
}) {
  const id = React.useId()
  const editSchedule = useEdit<Settings<ScheduleSpec>>()
  const { site, service, schedule } = resultingChange(change)
  const proposal = a.payload.site ?? a.payload.service ?? a.payload.schedule
  const known = [...db.credentials, ...db.mcpServers, ...db.serviceVolumes]
  const names = { known, missing: UNSEEN_CREDENTIAL }
  const namesOf = (ids: ID[]) => listAnd(ids.map((x) => known.find((item) => item.id === x)?.name ?? UNSEEN_ACCESS))
  const base = db.webHosting.baseDomain
  const customDomain = db.webSites.find((x) => x.id === site?.id)?.relay?.customDomain
  const activeDomain = customDomain && isDomainOn(customDomain.status) ? customDomain.unicodeDomain : null
  const stopsRun = !!schedule && schedule.after.mode === "script" && !!db.schedules.find((s) => s.id === schedule.id)?.activeSessionId
  const warnings = [
    ...(site ? siteWarnings(site, base, activeDomain, namesOf) : []),
    ...(service ? serviceWarnings(service) : []),
    ...(schedule ? scheduleWarnings(schedule, namesOf) : []),
    ...(schedule && proposal?.fromMode === "execution" ? ["The agent asked for this while working in Execution mode, so no plan review came before it."] : []),
    ...(stopsRun ? ["A run this schedule started is still going. Approving stops it, after asking you once more. Files it already changed are kept."] : []),
  ]
  const [what, current] = site ? ["web app", site.before] : service ? ["service", service.before] : ["schedule", schedule?.before ?? proposal]

  const comparison = <S extends object>(rows: SettingRow<S>[], of: Comparison<S> | undefined, askedFor: Comparison<S> | undefined) => {
    if (!of || !askedFor) return null
    const all = withSwitch(rows)
    return {
      changes: (
        <SettingChanges
          rows={all}
          before={of.before}
          after={of.after}
          asked={askedFor.after}
          labels={["Now", "After approval"]}
          none="These are the current settings, so approving changes nothing."
        />
      ),
      list: <SettingList rows={all} value={of.after} />,
    }
  }
  const shown =
    comparison(siteRows(names, base), site, asked.site) ??
    comparison(serviceRows(names), service, asked.service) ??
    comparison(scheduleRows({ known, missing: UNSEEN_ACCESS }, db), schedule, asked.schedule)

  return (
    <div className="space-y-4 border-t px-4 py-3.5">
      <p className="text-sm">
        This changes the {what} <span className="font-medium">{current?.name}</span>. Settings that aren't listed stay as they are.
      </p>
      <p className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
        Asked from a session in <ModeBadge mode={proposal?.fromMode ?? "plan"} plain /> mode.
      </p>
      <AgentReason text={a.payload.reason} />
      {shown?.changes}
      <div aria-live="polite" className="empty:hidden">
        {warnings.length > 0 && (
          <Callout tone="amber" title="Before you approve">
            <ul className="list-disc space-y-1 pl-4">
              {warnings.map((text) => (
                <li key={text}>{text}</li>
              ))}
            </ul>
          </Callout>
        )}
      </div>
      {schedule && (
        <>
          <ScheduleSignIns schedule={schedule.after} />
          <SettingList rows={[nextRunsRow(schedule.after)]} value={schedule.after} />
        </>
      )}
      {a.canApprove && change.site && (
        <Disclosure title={EDIT} hint="All settings of the app as they would be." forced={fix}>
          <SiteFields db={db} w={w} value={change.site.after} onChange={onEdit} siteId={change.site.id} idPrefix={`${id}-site`} showMissing />
          <Turn id={`${id}-on`} value={change.site.after.enabled} onChange={(enabled) => onEdit({ enabled })} />
        </Disclosure>
      )}
      {a.canApprove && change.service && (
        <Disclosure title={EDIT} hint="All settings of the service as they would be." forced={fix}>
          <ServiceFields
            w={w}
            value={change.service.after}
            onChange={onEdit}
            serviceId={change.service.id}
            idPrefix={`${id}-service`}
            switchedOffFrom={switchedOff(change.service)}
            showMissing
          />
          <Turn id={`${id}-on`} value={change.service.after.enabled} onChange={(enabled) => onEdit({ enabled })} />
        </Disclosure>
      )}
      {(schedule || !a.canApprove) && <Disclosure title="All settings after the change">{shown?.list}</Disclosure>}
      {a.canApprove && schedule && (
        <>
          <Button type="button" variant="outline" size="sm" onClick={() => editSchedule.open(schedule.after)}>
            <PencilLineIcon /> {EDIT}
          </Button>
          <FormDialog {...editSchedule.dialog}>
            <ScheduleForm workspace={w} schedule={editSchedule.item} onDraft={onEdit} onDone={editSchedule.close} />
          </FormDialog>
        </>
      )}
    </div>
  )
}
