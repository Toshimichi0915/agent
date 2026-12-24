import { cn } from "cn"
import {
  ExternalLinkIcon,
  GlobeIcon,
  LockIcon,
  PauseCircleIcon,
  PowerOffIcon,
  RadioIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  ShieldOffIcon,
  TriangleAlertIcon,
  WifiOffIcon,
  ZapIcon,
} from "lucide-react"
import * as React from "react"
import { Link } from "react-router"

import { customDomainProblem, wwwAlias } from "@shared/domains"
import { addressErrorText, domainErrorText, leftSettingText, RELAY_SETTING_LABELS, siteRejectionText, wwwErrorText } from "@shared/wording"
import { DeliveryPill, Disclosure, GraceCallout, NewTab, pauseDomain, RetryCertificate, UpgradeButton, UpgradeLink, UsageBar } from "@/components/relay"
import {
  Callout,
  CommitInput,
  CopyButton,
  CopyField,
  EmptyState,
  Mono,
  PageHeader,
  Pill,
  Row,
  RowButton,
  Rows,
  Section,
  StatusPill,
  toastResult,
  type Tone,
} from "@/components/shared"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { Switch } from "@/components/ui/switch"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { useBusy } from "@/hooks/use-busy"
import { useRemote } from "@/hooks/use-remote"
import { acceptRelayTerms, changeRelaySettings, reconnectRelay, setSiteEnabled, turnRelay } from "@/lib/actions"
import type { Failure } from "@/lib/api"
import { fullTime, isPast, plural, relTime, shortTime } from "@/lib/format"
import { certificateStatus, connectionStatus, domainStatus, hasPlan, isDomainOn, isValid, planLabel, wwwStatus, type PillStatus } from "@/lib/relay"
import { confirm, useDb, useMe, type ConfirmOptions } from "@/lib/store"
import type {
  CaaRecord,
  CaaRecords,
  OwnCertificate,
  RelayAdvancedSettings,
  RelayApp,
  RelayFeature,
  RelayPlan,
  RelaySettings,
  RelayView,
  TermsOffer,
} from "@/lib/types"

const hostOf = (url: string) => new URL(url).hostname
const willBeOn = ({ enabled, restart }: RelayView) => restart?.enabled ?? enabled
const needsRestartToStart = ({ enabled, restart }: RelayView) => !enabled && !!restart?.enabled
const withRelaysWords = (text: string, message: string | null) => (message ? `${text} The Relay says: ${message}` : text)

function LeftWhenOff({ relay }: { relay: RelayView }) {
  return relay.leftWhenOff.map((left) => <p key={left.setting}>{leftSettingText(left, "hortusd.json")}</p>)
}

function RestartNote({ relay }: { relay: RelayView }) {
  const db = useDb()
  const me = useMe()
  const { restart, leftWhenOff } = relay
  if (!willBeOn(relay) && leftWhenOff.length) {
    return (
      <Callout tone="amber" title="Without the Relay, this server needs other addresses">
        <div className="space-y-2">
          <LeftWhenOff relay={relay} />
          <p>If you have already changed the file, this page shows it after the restart.</p>
        </div>
      </Callout>
    )
  }
  if (!restart) return null
  const next = restart.consoleUrl.replace(/\/$/, "")
  const moves = next !== db.consoleUrl
  return (
    <Callout
      tone="amber"
      icon={<TriangleAlertIcon />}
      title={needsRestartToStart(relay) ? "Restart hortusd to start using the Relay" : "Restart hortusd to apply the new settings"}
    >
      {moves ? (
        <p>
          The Console then moves from {db.consoleUrl} to <strong>{next}</strong>, and everyone signs in again there.{" "}
          {hostOf(next) !== hostOf(db.consoleUrl) &&
            (me.hasPassword ? (
              "Passkeys from here don't work there: sign in with your password, then add a new one."
            ) : (
              <>
                Your passkeys don't work there, and you have no password.{" "}
                <Link className="underline underline-offset-2" to="/settings/security">
                  Set a password
                </Link>{" "}
                before you restart, or you can't sign in.
              </>
            ))}
        </p>
      ) : (
        "Agents that are working right now are interrupted by a restart."
      )}
    </Callout>
  )
}

function Terms({ terms }: { terms: TermsOffer }) {
  const [busy, run] = useBusy()
  return (
    <Callout
      tone="amber"
      icon={<TriangleAlertIcon />}
      title={`Accept the terms of ${terms.name}`}
      action={
        <RowButton
          size="sm"
          variant="outline"
          aria-busy={busy}
          onClick={() => void run(async () => void toastResult(await acceptRelayTerms(terms.directoryUrl), "Accepted. hortus now gets its certificates."))}
        >
          Accept
        </RowButton>
      }
    >
      hortus needs certificates so that browsers can open this server's addresses securely, and it gets them from {terms.name}. Without them, nobody can open
      the Console or private web apps through the Relay.{" "}
      {terms.termsUrl ? (
        <>
          Read the{" "}
          <NewTab className="underline underline-offset-2" href={terms.termsUrl}>
            terms of service
          </NewTab>{" "}
          first.
        </>
      ) : (
        "Read its terms of service first."
      )}
    </Callout>
  )
}

const confirmOff = (relay: RelayView) =>
  confirm({
    title: "Turn off Relay?",
    description: (
      <>
        {relay.carriesThisVisit && (
          <p className="font-medium text-foreground">
            You are using the Console through the Relay right now. This page stops working as soon as you turn the Relay off, and you can't turn it on again
            from here. Only someone on the server can, with <Mono>hortus relay on</Mono>.
          </p>
        )}
        {relay.enabled && (
          <p>
            Your Console, published web apps, custom domains, and SSH over port 443 can't be reached through this Relay until you turn it back on.{" "}
            {relay.endpoint} deletes this server's addresses
            {relay.usage.customDomains.active ? ` and stops serving its ${plural(relay.usage.customDomains.active, "custom domain")}` : ""}, but the enrollment
            is kept.
          </p>
        )}
        <LeftWhenOff relay={relay} />
      </>
    ),
    confirmText: "Turn off Relay",
    destructive: true,
  })

type Turn = { turn: (on: boolean) => void; busy: boolean; notes: React.ReactNode }

function useTurn(relay: RelayView): Turn {
  const [busy, run] = useBusy()
  const [refusal, setRefusal] = React.useState<Failure | null>(null)
  const [cutOff, setCutOff] = React.useState<string | null>(null)
  const isCutOff = cutOff !== null && (!relay.enabled || relay.connectedSince === cutOff)
  const turn = async (on: boolean) => {
    setRefusal(null)
    setCutOff(null)
    const isAsking = relay.enabled || relay.leftWhenOff.length > 0
    if (!on && isAsking && !(await confirmOff(relay))) return
    const r = await turnRelay(on)
    if (!r.ok) setRefusal(r)
    else if (!on && relay.carriesThisVisit) setCutOff(relay.connectedSince)
    else toastResult(r, on ? "Relay enabled" : "Relay turned off")
  }
  return {
    turn: (on) => void run(() => turn(on)),
    busy,
    notes: (
      <>
        {refusal && (
          <div role="alert">
            <Callout tone="rose" title={refusal.code ? "Nothing was changed" : "The server didn't answer"}>
              {refusal.error}
            </Callout>
          </div>
        )}
        {isCutOff && (
          <div role="alert">
            <Callout tone="amber" title="The Relay is off, so this page no longer works">
              You opened it through the Relay. To use the Relay again, run <Mono>hortus relay on</Mono> on the server.
            </Callout>
          </div>
        )}
      </>
    ),
  }
}

function Command({ title, command, label }: { title: string; command: string; label: string }) {
  return (
    <div>
      <p className="mb-1 text-xs font-medium">{title}</p>
      <CopyField small value={command} label={label} />
    </div>
  )
}

function TurnedOff({ relay, turning }: { relay: RelayView | null; turning?: Turn }) {
  return (
    <>
      <PageHeader
        title="Relay"
        description="Connect this server behind NAT or a firewall for automatic HTTPS, public web app caching, custom domains, and SSH over port 443."
      />
      <Section>
        {relay && turning && (
          <div className="mb-4 space-y-2.5 empty:hidden">
            {turning.notes}
            <RestartNote relay={relay} />
            {relay.leavingSince ? (
              <Callout tone="sky" icon={<Spinner decorative />} title="Telling the Relay that this server no longer uses it">
                {relay.endpoint} hasn't confirmed yet that it deleted this server's addresses and custom domains. hortus keeps trying for 7 days.
                {relay.problem && ` The last attempt failed: ${relay.problem}`}
              </Callout>
            ) : (
              relay.problem && <Callout tone="amber">{relay.problem}</Callout>
            )}
          </div>
        )}
        <EmptyState
          icon={<RadioIcon />}
          title="Relay is turned off"
          description={
            relay
              ? `This server is enrolled with ${relay.endpoint} (${relay.consoleHost}), but Relay is currently turned off. Re-enable it to resume automatic HTTPS, public edge caching, and SSH over port 443.`
              : "Your server is currently using direct hosting. Enroll with a hortus Relay on the server to get automatic HTTPS, edge caching for public apps, custom domains, and SSH over port 443."
          }
          action={
            turning && (
              <Button aria-busy={turning.busy} onClick={() => turning.turn(true)}>
                <RadioIcon /> Enable Relay
              </Button>
            )
          }
        />
        <div className="mt-4 rounded-xl border bg-card p-4">
          <p className="mb-3 text-xs font-medium text-muted-foreground">
            {relay ? "Or re-enable / re-enroll from your server's terminal" : "Enroll from your server's terminal"}
          </p>
          <div className="space-y-3">
            {relay && <Command title="Re-enable saved enrollment" command="hortus relay on" label="Copy enable Relay command" />}
            <Command title="Managed Relay" command="hortus relay login" label="Copy managed Relay login command" />
            <Command
              title="Self-hosted Relay"
              command="hortus relay enroll --endpoint relay.example.net --token"
              label="Copy self-hosted Relay enroll command"
            />
          </div>
          <div className="mt-3 space-y-1.5 text-xs text-muted-foreground">
            <p>
              Run these as the user that runs hortusd. They show the new addresses and settings of this server, and change nothing until you agree.{" "}
              <Mono>--token</Mono> asks for the token that the Relay's operator gave you. Without it, the command prints this server's public key for the
              configuration of a Relay of your own.
            </p>
            <p>
              The Relay's operator can't read the Console, private apps or SSH. It can read and change what visitors and public apps send each other, unless you
              turn off public edge caching.
            </p>
          </div>
        </div>
      </Section>
    </>
  )
}

const CIRCLE: Record<Tone, string> = {
  emerald: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
  sky: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
  amber: "bg-amber-500/15 text-amber-800 dark:text-amber-300",
  rose: "bg-rose-500/15 text-rose-700 dark:text-rose-300",
  violet: "bg-muted text-muted-foreground",
  neutral: "bg-muted text-muted-foreground",
}
const CARD_BORDER: Partial<Record<Tone, string>> = { sky: "border-amber-600/35", amber: "border-amber-600/35", rose: "border-rose-600/35" }

function Value({ label, title, mono, children }: { label: string; title?: string; mono?: boolean; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd title={title} className={cn("mt-0.5", mono ? "truncate font-mono text-[0.8125rem]" : "tabular-nums")}>
        {children ?? "—"}
      </dd>
    </div>
  )
}

function EdgePill({ relay: { settings, features } }: { relay: RelayView }) {
  if (features.publicApps.isUsed) {
    return (
      <Pill tone="sky" icon={<ZapIcon />} focusable title="Public apps are delivered through the Relay edge with compression and optional caching.">
        Public edge active
      </Pill>
    )
  }
  if (settings.publicApps && features.publicApps.isOffered !== false) return null
  return (
    <Pill icon={<LockIcon />} focusable title="All apps stay end-to-end encrypted directly to this server.">
      Encrypted only
    </Pill>
  )
}

function Connection({ relay, notes }: { relay: RelayView; notes: React.ReactNode }) {
  const { plan, blocked } = relay
  const status = connectionStatus(relay)
  const name = planLabel(plan)
  const Icon = status.tone === "rose" ? WifiOffIcon : status.tone === "amber" ? TriangleAlertIcon : RadioIcon
  return (
    <Section>
      <div className={cn("rounded-xl border bg-card p-4", CARD_BORDER[status.tone])}>
        <div className="flex flex-wrap items-start gap-3.5">
          <div className={cn("flex size-10 shrink-0 items-center justify-center rounded-full", CIRCLE[status.tone])}>
            {status.busy ? <Spinner decorative className="size-4" /> : <Icon aria-hidden className="size-5" />}
          </div>
          <div role="status" className="min-w-0 flex-1 [overflow-wrap:anywhere]">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-semibold">{status.label}</span>
              {name && <Pill tone={plan.name === "oss" ? "neutral" : plan.name === "free" ? "amber" : "violet"}>{name}</Pill>}
              <EdgePill relay={relay} />
            </div>
            <p className="mt-0.5 text-sm text-muted-foreground">{status.detail}</p>
            {relay.enabled && !relay.connectedSince && relay.problem && <p className="mt-1 text-xs text-rose-700 dark:text-rose-400">{relay.problem}</p>}
          </div>
        </div>
        <dl className="mt-4 grid gap-3 border-t pt-3.5 text-sm sm:grid-cols-2 lg:grid-cols-4">
          <Value label="Relay server" title={relay.endpoint} mono>
            {relay.endpoint}
          </Value>
          <Value label="Relay node" title={relay.nodeId ?? undefined} mono>
            {relay.nodeId}
          </Value>
          <Value label="Latency">{relay.rttMs === null ? null : `${relay.rttMs} ms`}</Value>
          <Value label="Connected since" title={relay.connectedSince ? fullTime(relay.connectedSince) : undefined}>
            {relay.connectedSince && shortTime(relay.connectedSince)}
          </Value>
        </dl>
      </div>
      <div className="mt-3 space-y-2.5 empty:hidden">
        {notes}
        {relay.terms && <Terms terms={relay.terms} />}
        <RestartNote relay={relay} />
        {relay.enabled && relay.connectedSince && relay.problem && (
          <Callout tone="amber" title="The Relay can be reached, but a newer connection to it failed">
            {relay.problem} The current connection still works, and hortus keeps trying.
          </Callout>
        )}
        <GraceCallout plan={plan} />
        {!plan.publicApps && (
          <Callout
            tone="amber"
            icon={<ShieldAlertIcon />}
            title="Public web apps require Relay account verification"
            action={<UpgradeButton url={plan.upgradeUrl} label="Verify account" />}
          >
            Private apps continue working normally. Public apps can't be opened until your Relay account is verified.
          </Callout>
        )}
        {blocked.addresses.length + blocked.domains.length > 0 && (
          <Callout tone="rose" icon={<ShieldOffIcon />} title="Blocked addresses on this Relay">
            <ul className="mt-1 list-disc space-y-0.5 pl-4 text-xs">
              {[...blocked.addresses.map(({ subdomain, reason }) => [subdomain, reason]), ...blocked.domains.map(({ domain, reason }) => [domain, reason])].map(
                ([name, reason]) => (
                  <li key={name}>
                    <Mono>{name}</Mono> — {reason!.replaceAll("_", " ")}
                  </li>
                ),
              )}
            </ul>
          </Callout>
        )}
      </div>
    </Section>
  )
}

type QuotaProps = { title: string; active: number; limit: number | null; most: number; unavailable?: string; children: React.ReactNode; link?: React.ReactNode }

function Quota({ title, active, limit, most, unavailable, children, link }: QuotaProps) {
  return (
    <div className="rounded-xl border bg-card p-4">
      <div className="flex items-baseline justify-between gap-2">
        <h3 className="text-xs font-medium text-muted-foreground">{title}</h3>
        <span className="text-xs text-muted-foreground tabular-nums">
          {unavailable ?? (limit === null ? `${active} active · up to ${most}` : `${active} of ${limit}`)}
        </span>
      </div>
      <p className="mt-1 text-2xl font-semibold tracking-tight tabular-nums" aria-hidden>
        {unavailable ? (
          <span className="text-base font-medium text-muted-foreground">Unavailable</span>
        ) : (
          <>
            {active}
            {limit !== null && <span className="text-base font-normal text-muted-foreground"> / {limit}</span>}
          </>
        )}
      </p>
      {!unavailable && !!limit && (
        <div className="mt-2.5">
          <UsageBar label={`${title} quota used`} active={active} limit={limit} />
        </div>
      )}
      <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
        <span>{children}</span>
        {link}
      </div>
    </div>
  )
}

function whyNoDomains({ settings, features, plan }: RelayView): [state: string, why: string] | null {
  if (features.publicApps.isOffered === false) return ["Not supported", "Your current Relay server supports encrypted passthrough only."]
  if (features.customDomains.isOffered === false) return ["Not supported", "Your current Relay server doesn't offer custom domains."]
  if (!settings.publicApps) return ["Off", "Enable Public edge caching below to support custom domains on public apps."]
  if (!plan.publicApps) return ["Not verified", "Custom domains need public apps, which your Relay account may not have before it is verified."]
  return null
}

function Usage({ relay }: { relay: RelayView }) {
  const { plan, usage } = relay
  const noDomains = whyNoDomains(relay)
  return (
    <Section title={hasPlan(plan) ? "Plan & usage" : "Usage & limits"}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Quota title="Published web apps" active={usage.apps.active} limit={plan.maxApps && usage.apps.limit} most={usage.apps.limit}>
          {plan.maxApps
            ? `If ${hasPlan(plan) ? "your plan" : "capacity"} limits shrink, the oldest apps stay online and newer ones pause cleanly.`
            : `This Relay sets no limit of its own. hortus publishes up to ${usage.apps.limit} apps, oldest first.`}
        </Quota>
        <Quota
          title="Custom domains"
          active={usage.customDomains.active}
          limit={plan.customDomains ? plan.maxCustomDomains && usage.customDomains.limit : 0}
          most={usage.customDomains.limit}
          unavailable={noDomains?.[0]}
          link={!noDomains && !plan.customDomains && <UpgradeLink url={plan.upgradeUrl} label="Upgrade" />}
        >
          {noDomains
            ? noDomains[1]
            : plan.customDomains
              ? "Available on public apps. Pausing a domain never takes the app offline."
              : plan.name === "free"
                ? "Custom domains aren't included on the Free plan."
                : "Custom domains aren't enabled on this Relay."}
        </Quota>
      </div>
    </Section>
  )
}

async function disable({ id, name, workspaceName }: RelayApp) {
  const ok = await confirm({
    title: `Disable “${name}”?`,
    description: `This turns off “${name}” in ${workspaceName} and frees its published app slot immediately. Its files and settings are kept so a Workspace Admin can turn it back on later.`,
    confirmText: "Disable app",
    destructive: true,
  })
  if (ok) toastResult(await setSiteEnabled(id, false), `“${name}” turned off`)
}

function AppRow({ app, isConnected }: { app: RelayApp; isConnected: boolean }) {
  const [busy, run] = useBusy()
  const disableId = React.useId()
  const { id, name, workspaceName, created, visibility, isServedByRelay, rejected, customDomain } = app
  const domain = customDomain?.unicodeDomain
  const host = customDomain?.status === "active" ? customDomain.unicodeDomain : app.address
  return (
    <TableRow>
      <TableCell className="min-w-32 whitespace-normal">
        <p className="text-sm font-medium [overflow-wrap:anywhere]">{name}</p>
        <p className="text-xs text-muted-foreground">
          {workspaceName} · created <span title={fullTime(created)}>{relTime(created)}</span>
        </p>
      </TableCell>
      <TableCell className="min-w-44 whitespace-normal">
        <NewTab
          href={`https://${host}`}
          className="inline-flex items-center gap-1 rounded-sm font-mono text-xs text-foreground underline-offset-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="[overflow-wrap:anywhere]">{host}</span>
          <ExternalLinkIcon className="size-3 shrink-0 text-muted-foreground" />
        </NewTab>
        <div className="mt-1 flex flex-wrap items-center gap-1">
          <DeliveryPill visibility={visibility} isServedByRelay={isServedByRelay} />
          {rejected && <Pill tone="rose">Not published</Pill>}
        </div>
        {rejected && <p className="mt-1 text-xs text-rose-700 dark:text-rose-400">{siteRejectionText(rejected)}</p>}
      </TableCell>
      <TableCell className="whitespace-normal">
        {customDomain ? (
          <>
            <p className="font-mono text-xs [overflow-wrap:anywhere]">{domain}</p>
            <div className="mt-1">
              <StatusPill {...domainStatus(customDomain, { isOn: true, isConnected })} />
            </div>
          </>
        ) : (
          <span className="text-xs text-muted-foreground">
            <span aria-hidden>—</span>
            <span className="sr-only">None</span>
          </span>
        )}
      </TableCell>
      <TableCell className="text-right">
        <div className="flex flex-wrap justify-end gap-1.5">
          {customDomain && isDomainOn(customDomain.status) && (
            <RowButton
              size="sm"
              variant="outline"
              heir={disableId}
              aria-label={`Pause domain ${domain}`}
              aria-busy={busy}
              onClick={() => void run(() => pauseDomain(id, domain!, name))}
            >
              <PauseCircleIcon /> Pause domain
            </RowButton>
          )}
          <RowButton id={disableId} size="sm" variant="outline" aria-label={`Disable ${name}`} aria-busy={busy} onClick={() => void run(() => disable(app))}>
            <PowerOffIcon /> Disable
          </RowButton>
        </div>
      </TableCell>
    </TableRow>
  )
}

function Paused({ apps, domains, plan }: { apps: string[]; domains: string[]; plan: RelayPlan }) {
  const count = (names: string[], one: string, many: string) =>
    names.length > 0 && (
      <>
        <strong>{names.length}</strong> paused {names.length === 1 ? one : many} ({names.join(", ")})
      </>
    )
  if (!apps.length && !domains.length) return null
  return (
    <div className="mt-3">
      <Callout title={hasPlan(plan) ? "Paused by plan limits" : "Paused by capacity limits"}>
        {count(apps, "app", "apps")}
        {apps.length > 0 && domains.length > 0 && " and "}
        {count(domains, "custom domain", "custom domains")}. To avoid surprises, hortus never re-enables paused items automatically. Workspace Admins can
        re-enable them from their workspace's Web apps page once slots are free.
      </Callout>
    </div>
  )
}

function Apps({ relay }: { relay: RelayView }) {
  const { apps, appsOverLimit, plan } = relay
  const pausedDomains = apps.flatMap(({ customDomain }) => (customDomain?.status === "paused_quota" ? [customDomain.unicodeDomain] : []))
  return (
    <Section
      title="Active apps across workspaces"
      description={`Ordered oldest first (the order kept if ${hasPlan(plan) ? "plan" : "capacity"} limits shrink). Shows routing metadata only, no workspace files or private app data.`}
    >
      {apps.length === 0 ? (
        <EmptyState
          icon={<GlobeIcon />}
          title="No published apps"
          description={
            relay.webBaseDomain
              ? "When a Workspace Admin publishes a web app, its routing status and custom domain appear here."
              : "The Relay gave this server no domain for web apps, so it can't publish any through the Relay."
          }
        />
      ) : (
        <div className="overflow-hidden rounded-xl border bg-card">
          <Table label="Active apps across workspaces">
            <TableHeader>
              <TableRow>
                <TableHead>App &amp; workspace</TableHead>
                <TableHead>Address &amp; delivery</TableHead>
                <TableHead>Custom domain</TableHead>
                <TableHead className="text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {apps.map((app) => (
                <AppRow key={app.id} app={app} isConnected={!!relay.connectedSince} />
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      <Paused apps={appsOverLimit.map(({ name }) => name)} domains={pausedDomains} plan={plan} />
    </Section>
  )
}

const FEATURES: { feature: RelayFeature; tone: Tone; label: string; hint: string }[] = [
  {
    feature: "sharedCertificate",
    tone: "neutral",
    label: "Wildcard HTTPS",
    hint: "Automatic wildcard certificates for private and default web app addresses.",
  },
  { feature: "appCertificates", tone: "neutral", label: "Per-app HTTPS", hint: "Automatic single-hostname certificates for individual apps." },
  { feature: "publicApps", tone: "sky", label: "Public edge caching", hint: "Fast delivery, compression, and static-asset caching for public web apps." },
  { feature: "customDomains", tone: "sky", label: "Custom domains", hint: "Attach your own domains to public web apps with automatic HTTPS." },
  { feature: "ssh", tone: "emerald", label: "SSH over port 443", hint: "Members can connect with SSH and SFTP through the Relay on port 443." },
]

function Identity({ relay }: { relay: RelayView }) {
  const used = FEATURES.filter(({ feature }) => relay.features[feature].isUsed)
  const suggestsBase =
    !!relay.webBaseDomain &&
    !hasPlan(relay.plan) &&
    relay.plan.customDomains &&
    relay.settings.publicApps &&
    relay.features.customDomains.isOffered !== false &&
    !customDomainProblem(relay.webBaseDomain, false, { console: relay.consoleHost, web: relay.webBaseDomain, relay: null })
  return (
    <Section title="Instance identity & features">
      <Rows>
        <Row label="Instance ID">
          <Mono>{relay.instanceId}</Mono>
        </Row>
        <Row label="Console address">
          <Mono>{relay.consoleHost}</Mono>
        </Row>
        <Row
          label="Default web apps domain"
          description={
            relay.webBaseDomain
              ? `Used for each app's built-in address.${suggestsBase ? ` One public app can also use ${relay.webBaseDomain} itself, as its custom domain.` : ""}`
              : "The Relay gave this server no domain for web apps. Ask the Relay's operator, then enroll this server again."
          }
        >
          {relay.webBaseDomain ? <Mono>*.{relay.webBaseDomain}</Mono> : <span className="text-sm text-muted-foreground">Off</span>}
        </Row>
        <Row label="Tunnel public key" description="Ed25519 key identifying this server. Used to verify custom domain ownership TXT records.">
          <span className="max-w-52 truncate font-mono text-xs text-muted-foreground" title={relay.tunnelPublicKey}>
            {relay.tunnelPublicKey}
          </span>
          <CopyButton text={relay.tunnelPublicKey} label="Copy tunnel public key" />
        </Row>
        <Row label="Active features">
          {used.length > 0 ? (
            <div className="flex flex-wrap gap-1.5 sm:justify-end">
              {used.map(({ feature, tone, label, hint }) => (
                <Pill key={feature} tone={tone} title={hint} focusable>
                  {label}
                </Pill>
              ))}
            </div>
          ) : (
            <span className="text-sm text-muted-foreground">{relay.connectedSince ? "None" : "Known once connected"}</span>
          )}
        </Row>
      </Rows>
    </Section>
  )
}

function Expiry({ at }: { at: string }) {
  return (
    <span className="text-xs text-muted-foreground" title={fullTime(at)}>
      {isPast(at) ? "Expired" : "Expires"} {relTime(at)}
    </span>
  )
}

type CertificateRowProps = { id?: string; host: string; scope: string; encryption: React.ReactNode; status: React.ReactNode; action: React.ReactNode }

function CertificateRow({ id, host, scope, encryption, status, action }: CertificateRowProps) {
  return (
    <TableRow>
      <TableCell className="min-w-40 whitespace-normal">
        <p id={id} className="font-mono text-xs font-medium [overflow-wrap:anywhere] outline-none">
          {host}
        </p>
        <p className="text-xs text-muted-foreground">{scope}</p>
      </TableCell>
      <TableCell className="whitespace-normal">
        {encryption}
        <p className="mt-1 text-[0.6875rem] text-muted-foreground">ECDSA P-384</p>
      </TableCell>
      <TableCell className="min-w-44 whitespace-normal">{status}</TableCell>
      <TableCell className="text-right">{action}</TableCell>
    </TableRow>
  )
}

const problemText = (text: string) => <p className="mt-1 text-xs text-rose-700 dark:text-rose-400">{text}</p>

function OwnCertificateRow({ certificate, relay }: { certificate: OwnCertificate; relay: RelayView }) {
  const id = React.useId()
  const { use, name, siteId, validUntil, sha256, error, isOrdering } = certificate
  const app = relay.apps.find((other) => other.id === siteId)
  const { detail } = certificateStatus(certificate, !!relay.connectedSince, true)
  const failed = !!error && !isOrdering
  const works = isValid(certificate)
  const [tone, label, Icon] = failed
    ? (["rose", "Needs attention", ShieldOffIcon] as const)
    : works
      ? (["emerald", "Active", ShieldCheckIcon] as const)
      : isOrdering
        ? (["sky", "Setting up HTTPS…", null] as const)
        : (["neutral", "Not set up yet", null] as const)
  return (
    <CertificateRow
      id={id}
      host={name}
      scope={use === "console" ? "Console" : use === "all_apps" ? "Private & default apps" : `Single app (${app?.name ?? name})`}
      encryption={<Pill icon={<LockIcon />}>Local key · Encrypted</Pill>}
      status={
        <>
          <div className="flex flex-wrap items-center gap-1.5">
            <Pill tone={tone} icon={Icon ? <Icon /> : isOrdering && <Spinner decorative className="size-3" />}>
              {label}
            </Pill>
            {validUntil && <Expiry at={validUntil} />}
          </div>
          <p role="status" className="sr-only">
            {name}: {label}.
          </p>
          {failed ? problemText(detail) : !works && <p className="mt-1 text-xs text-muted-foreground">{detail}</p>}
          {sha256 && (
            <div className="mt-1 flex items-center gap-1 text-[0.6875rem] text-muted-foreground">
              <span className="font-mono">SHA-256: {sha256.slice(0, 17)}…</span>
              <CopyButton text={sha256} label={`Copy SHA-256 for ${name}`} className="size-5" />
            </div>
          )}
        </>
      }
      action={
        failed ? (
          <RetryCertificate certificate={certificate} heir={id} variant="default" size="sm" />
        ) : (
          <span className="text-xs text-muted-foreground">{works ? "Renews" : "Set up"} automatically</span>
        )
      }
    />
  )
}

type EdgeCertificate = { host: string; scope: string; status: PillStatus; error: string | null; until: string | null }

function edgeCertificates({ apps, connectedSince }: RelayView): EdgeCertificate[] {
  const relay = { isOn: true, isConnected: !!connectedSince }
  return apps.flatMap(({ name, address, isServedByRelay, rejected, edge, customDomain }) => {
    if (!isServedByRelay || rejected) return []
    const rows: EdgeCertificate[] = []
    if (edge) {
      const status: PillStatus = edge.error
        ? { tone: "rose", label: "Needs attention" }
        : edge.status === "active"
          ? { tone: "emerald", label: "Active" }
          : { tone: "sky", label: "Setting up HTTPS…", busy: true }
      rows.push({
        host: address,
        scope: `Public app (${name})`,
        status,
        error: edge.error && withRelaysWords(addressErrorText(edge.error), edge.message),
        until: edge.certNotAfter,
      })
    }
    if (!customDomain || !["active", "provisioning_tls", "error"].includes(customDomain.status)) return rows
    const { unicodeDomain, error, wwwError } = customDomain
    rows.push({
      host: unicodeDomain,
      scope: `Custom domain (${name})`,
      status: domainStatus(customDomain, relay),
      error: error && withRelaysWords(domainErrorText(error), customDomain.message),
      until: customDomain.certNotAfter,
    })
    const www = wwwStatus(customDomain, relay)
    if (www) {
      rows.push({
        host: wwwAlias(unicodeDomain),
        scope: `www redirect (${name})`,
        status: www,
        error: wwwError && wwwErrorText(wwwError),
        until: null,
      })
    }
    return rows
  })
}

function Certificates({ relay }: { relay: RelayView }) {
  const isWildcard = relay.settings.sharedCertificate && relay.features.sharedCertificate.isOffered !== false
  return (
    <Section
      title="HTTPS certificates"
      description="Automatic ECDSA P-384 certificates. Private keys for your Console and private apps stay on this server and are never shared with the Relay."
      actions={
        relay.webBaseDomain && (
          <Pill
            focusable
            title={
              isWildcard ? "One local wildcard certificate covers all private and default app addresses." : "Each private app gets its own local certificate."
            }
          >
            {isWildcard ? "Mode: Wildcard HTTPS" : "Mode: Per-app HTTPS"}
          </Pill>
        )
      }
    >
      <div className="overflow-hidden rounded-xl border bg-card">
        <Table label="HTTPS certificates">
          <TableHeader>
            <TableRow>
              <TableHead>Hostname &amp; scope</TableHead>
              <TableHead>Encryption</TableHead>
              <TableHead>Status &amp; expiry</TableHead>
              <TableHead className="text-right">Action</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {relay.certificates.map((certificate) => (
              <OwnCertificateRow key={certificate.name} certificate={certificate} relay={relay} />
            ))}
            {edgeCertificates(relay).map(({ host, scope, status, error, until }) => (
              <CertificateRow
                key={host}
                host={host}
                scope={scope}
                encryption={
                  <Pill tone="sky" icon={<ZapIcon />}>
                    Relay edge
                  </Pill>
                }
                status={
                  <>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <StatusPill {...status} />
                      {until && <Expiry at={until} />}
                    </div>
                    {error && problemText(error)}
                  </>
                }
                action={<span className="text-xs text-muted-foreground">Managed by Relay</span>}
              />
            ))}
          </TableBody>
        </Table>
      </div>
    </Section>
  )
}

const CAA_GROUPS: { authority: CaaRecord["authority"]; title: string; description: string }[] = [
  {
    authority: "server",
    title: "Console & Private apps (keys stay on this server)",
    description:
      "Optional DNS CAA records restricting certificate issuance for your Console and end-to-end encrypted private apps to this server's automatic HTTPS account.",
  },
  {
    authority: "relay",
    title: "Public apps & custom domains (Relay edge HTTPS)",
    description: "If you publish CAA records on a custom domain, include this record so the Relay can issue and renew single-hostname edge certificates.",
  },
]

function CaaList() {
  const { data, failure, loading, reload } = useRemote<CaaRecords>("/api/admin/relay/caa", { live: false })
  if (failure) {
    return (
      <Callout
        tone="amber"
        action={
          <Button size="sm" variant="outline" aria-busy={loading} onClick={reload}>
            Try again
          </Button>
        }
      >
        {failure.error}
      </Callout>
    )
  }
  if (!data) {
    return (
      <p role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
        <Spinner decorative className="size-3.5" /> Asking the certificate authority how its records look…
      </p>
    )
  }
  return (
    <>
      {data.unknownRelayAuthority && (
        <Callout tone="amber" icon={<TriangleAlertIcon />} title="The records for public apps are missing">
          The Relay gets certificates for public web apps itself, but doesn't say from which certificate authority. With the records for the web apps' domain
          alone, public web apps lose their certificates. Ask the Relay's operator first.
        </Callout>
      )}
      {CAA_GROUPS.map(({ authority, title, description }) => {
        const records = data.records.filter((record) => record.authority === authority)
        return (
          records.length > 0 && (
            <div key={authority} className="space-y-2">
              <div>
                <h3 className="text-xs font-semibold">{title}</h3>
                <p className="text-xs text-muted-foreground">{description}</p>
              </div>
              <ul className="space-y-1.5">
                {records.map(({ name, tag, value }) => (
                  <li key={`${name} ${tag} ${value}`}>
                    <CopyField small value={`${name}. IN CAA 0 ${tag} "${value}"`} label={`Copy CAA record for ${name}`} />
                  </li>
                ))}
              </ul>
            </div>
          )
        )
      })}
      <p className="text-xs text-muted-foreground">
        Add them where you manage the DNS of a name. They count for the name and all names under it. A name with a CNAME record can't have CAA records too.
        Replace its CNAME with A and AAAA records, or add the CAA records to the domain above it. If you host other names under one of these domains elsewhere,
        also allow the authorities that those names use, unless they have CAA records of their own.
      </p>
    </>
  )
}

function Addresses({ kind, ips }: { kind: string; ips: string[] }) {
  return (
    <div className="flex flex-wrap items-center gap-1.5 sm:justify-end">
      {ips.map((ip) => (
        <span key={ip} className="inline-flex items-center gap-1">
          <Mono>{ip}</Mono>
          <CopyButton text={ip} label={`Copy ${kind} ${ip}`} className="size-6" />
        </span>
      ))}
    </div>
  )
}

function Dns({ relay: { dnsTargets, advanced, settings, features } }: { relay: RelayView }) {
  const targets = settings.publicApps && features.customDomains.isOffered !== false ? dnsTargets : null
  return (
    <Section
      title={targets ? "Custom domain DNS & CAA records" : "DNS CAA records"}
      description={
        targets
          ? "Targets for pointing custom domains at this Relay. Workspace Admins also see exact copyable records inside each app's Custom domain setup."
          : "Optional DNS CAA records if your domain restricts which certificate authorities may issue HTTPS certificates."
      }
    >
      {targets && (
        <Rows>
          {targets.cnameTarget && (
            <Row label="CNAME target" description="Recommended for subdomains such as status.yourdomain.com.">
              <Mono>{targets.cnameTarget}</Mono>
              <CopyButton text={targets.cnameTarget} label="Copy CNAME target" />
            </Row>
          )}
          {targets.ipv4.length > 0 && (
            <Row
              label="IPv4 addresses (A)"
              description={
                targets.cnameTarget
                  ? "For root domains (such as yourdomain.com) when your DNS provider doesn't support ALIAS/ANAME."
                  : "This Relay has no CNAME target, so every custom domain uses these addresses."
              }
            >
              <Addresses kind="IPv4" ips={targets.ipv4} />
            </Row>
          )}
          {targets.ipv6.length > 0 && (
            <Row label="IPv6 addresses (AAAA)">
              <Addresses kind="IPv6" ips={targets.ipv6} />
            </Row>
          )}
        </Rows>
      )}
      <Disclosure title="Optional DNS CAA records" hint="For domains that restrict certificate authorities" className={targets ? "mt-3" : undefined}>
        <div key={`${advanced.directoryUrl} ${settings.publicApps}`} className="space-y-4 px-4 py-3.5">
          <CaaList />
        </div>
      </Disclosure>
    </Section>
  )
}

const NOT_OFFERED: Record<keyof RelaySettings, string> = {
  ssh: "Your current Relay server doesn't allow SSH for this server at the moment.",
  publicApps: "Your current Relay server supports encrypted passthrough only, so public edge caching and custom domains aren't available.",
  sharedCertificate: "Your current Relay server doesn't offer automatic wildcard certificates, so per-app HTTPS is used instead.",
}

const SAVED: Partial<Record<`${keyof RelaySettings}:${boolean}`, string>> = {
  "publicApps:true": "Public edge enabled",
  "publicApps:false": "Switched to encrypted-only mode",
}

const QUESTIONS: Partial<Record<`${keyof RelaySettings}:${boolean}`, (relay: RelayView) => ConfirmOptions>> = {
  "ssh:false": () => ({
    title: "Turn off SSH over port 443?",
    description: (
      <>
        <p>
          Everyone who is connected over SSH through the Relay is disconnected now. If you are one of them, so are you: save your work in open editors first.
        </p>
        <p>SSH connections that reach this server directly aren't affected.</p>
      </>
    ),
    confirmText: "Turn off",
    destructive: true,
  }),
  "publicApps:true": () => ({
    title: "Turn on the public edge?",
    description: (
      <p>
        The Relay then serves public apps itself, so its operator can read and change everything that visitors and these apps send each other, such as passwords
        typed into them. The Console, private apps and SSH always stay end-to-end encrypted.
      </p>
    ),
    confirmText: "Turn on public edge",
  }),
  "publicApps:false": ({ usage: { customDomains } }) => ({
    title: "Switch to encrypted-only mode?",
    description: (
      <>
        <p>
          {customDomains.active > 0
            ? `Public apps will stop using Relay edge caching, and ${customDomains.active} active custom ${customDomains.active === 1 ? "domain" : "domains"} will pause until a Workspace Admin turns ${customDomains.active === 1 ? "it" : "each"} back on by hand. Public apps stay online at their default addresses.`
            : "Public apps will stop using Relay edge caching and custom domains, and instead run end-to-end encrypted directly from this server."}
        </p>
        <p>hortus gets new certificates for the public apps, so they may be unreachable for a minute or two.</p>
      </>
    ),
    confirmText: "Turn off public edge",
    destructive: true,
  }),
  "sharedCertificate:false": () => ({
    title: "Get a certificate for each app?",
    description: (
      <p>
        The names of all web apps, private ones too, are then published in certificate logs that anyone can search. Once a name is in there, it can't be taken
        out again.
      </p>
    ),
    confirmText: "Publish the names",
    destructive: true,
  }),
}

function Choice({ relay, setting, children }: { relay: RelayView; setting: keyof RelaySettings; children: React.ReactNode }) {
  const [busy, run] = useBusy()
  const id = `relay-${setting}`
  const impossible = setting === "ssh" && !relay.sshServerOn
  const change = async (on: boolean) => {
    const question = relay.enabled && QUESTIONS[`${setting}:${on}`]
    if (question && !(await confirm(question(relay)))) return
    toastResult(await changeRelaySettings({ [setting]: on }), SAVED[`${setting}:${on}`] ?? "Saved")
  }
  return (
    <Row
      label={RELAY_SETTING_LABELS[setting]}
      htmlFor={id}
      description={
        <>
          {children}
          {!impossible && relay.features[setting].isOffered === false && <span className="mt-1 block font-medium text-foreground">{NOT_OFFERED[setting]}</span>}
        </>
      }
    >
      <Switch
        id={id}
        checked={relay.settings[setting] && !impossible}
        disabled={impossible}
        aria-disabled={busy || undefined}
        onCheckedChange={(on) => void run(() => change(on))}
      />
    </Row>
  )
}

const PATH_FIELD = "[&_input]:font-mono [&_input]:text-[0.8125rem]"

type FieldProps = {
  relay: RelayView
  setting: keyof Omit<RelayAdvancedSettings, "allowPrivateAddresses">
  label: string
  placeholder?: string
  children: React.ReactNode
}

function AdvancedField({ relay, setting, label, placeholder, children }: FieldProps) {
  const id = `relay-${setting}`
  return (
    <Row label={label} htmlFor={id} description={children}>
      <CommitInput
        id={id}
        value={relay.advanced[setting]}
        allowEmpty={setting !== "directoryUrl"}
        placeholder={placeholder}
        className={PATH_FIELD}
        onCommit={(value) => changeRelaySettings({ [setting]: value || null })}
      />
    </Row>
  )
}

function PrivateAddresses({ allowed }: { allowed: boolean }) {
  const [busy, run] = useBusy()
  return (
    <Row
      label="Allow private network Relay address"
      htmlFor="relay-private-addresses"
      description="For a self-hosted Relay in a private network. Lets custom domains point to its private addresses, and lets sandboxes reach it on ports other than 80 and 443 as far as the network settings allow. hortus connects to the Relay either way."
    >
      <Switch
        id="relay-private-addresses"
        checked={allowed}
        aria-disabled={busy || undefined}
        onCheckedChange={(on) => void run(async () => void toastResult(await changeRelaySettings({ allowPrivateAddresses: on }), "Saved"))}
      />
    </Row>
  )
}

function Settings({ relay, turning }: { relay: RelayView; turning: Turn }) {
  return (
    <Section title="Relay settings" description="How this server connects to the Relay and manages automatic HTTPS certificates.">
      <Rows>
        <Row
          label="Enable Relay connection"
          htmlFor="relay-enabled"
          description="Turn off to switch back to direct hosting without deleting your Relay enrollment. The Relay then deletes this server's addresses and custom domains until you turn it back on."
        >
          <Switch id="relay-enabled" checked={willBeOn(relay)} aria-disabled={turning.busy || undefined} onCheckedChange={turning.turn} />
        </Row>
        <Choice relay={relay} setting="publicApps">
          Accelerate public apps through the Relay edge with compression, static caching, and custom domains. The Relay's operator can then read and change what
          visitors and these apps send each other. Private apps and the Console always stay end-to-end encrypted.
        </Choice>
        <Choice relay={relay} setting="ssh">
          {relay.sshServerOn ? (
            "Let members connect with SSH and SFTP through the Relay when direct SSH ports are blocked by a firewall."
          ) : (
            <>
              SSH is turned off on this server. To offer it, set <Mono>ssh.listen</Mono> in hortusd.json and restart hortusd.
            </>
          )}
        </Choice>
        <Choice relay={relay} setting="sharedCertificate">
          Use one local wildcard certificate for private apps instead of issuing one per app. It also keeps the names of private apps out of the public
          certificate logs.
        </Choice>
      </Rows>
      <Disclosure title="Advanced Relay & certificate settings" hint="Self-hosted endpoints, pinning, custom CA" className="mt-3">
        <Rows className="rounded-none border-0">
          <Row
            label="Relay server address"
            description={
              <>
                To use another Relay, turn this one off, then run <Mono>hortus relay login</Mono> or <Mono>hortus relay enroll</Mono> on the server.
              </>
            }
          >
            <Mono>{relay.endpoint}</Mono>
          </Row>
          <AdvancedField relay={relay} setting="directoryUrl" label="Certificate authority directory URL">
            Directory URL for automatic HTTPS certificates (Let's Encrypt production by default).
            {relay.terms && <span className="mt-1 block font-medium text-foreground">Accept the terms of {relay.terms.name} at the top of this page.</span>}
          </AdvancedField>
          <AdvancedField relay={relay} setting="directoryCaBundle" label="Custom certificate authority bundle path" placeholder="/etc/hortus/acme-ca.pem">
            Optional PEM file path to trust a private certificate authority (for example, an internal Pebble or step-ca server).
          </AdvancedField>
          <AdvancedField relay={relay} setting="spkiPin" label="Relay certificate pin" placeholder="64-character hex SHA-256">
            Optional 64-character hex SHA-256 public key pin for self-hosted Relays.
          </AdvancedField>
          <AdvancedField relay={relay} setting="caBundle" label="Relay server certificate authority bundle path" placeholder="/etc/hortus/relay-ca.pem">
            Optional PEM file path to trust a private certificate authority for the Relay tunnel connection.
          </AdvancedField>
          <PrivateAddresses allowed={relay.advanced.allowPrivateAddresses} />
        </Rows>
      </Disclosure>
    </Section>
  )
}

function HeaderActions({ relay: { enabled, connectedSince, plan } }: { relay: RelayView }) {
  const [busy, run] = useBusy()
  const cutsOff = connectedSince ? " SSH sessions and other connections that stay open close in a few minutes." : ""
  return (
    <>
      {enabled && (
        <Button
          variant="outline"
          size="sm"
          aria-busy={busy}
          onClick={() => void run(async () => void toastResult(await reconnectRelay(), `hortus is reconnecting to the Relay.${cutsOff}`))}
        >
          <RefreshCwIcon /> Reconnect
        </Button>
      )}
      <UpgradeButton url={plan.upgradeUrl} label={plan.name === "free" ? "Upgrade plan" : "Manage billing"} variant="default" />
    </>
  )
}

function Enrolled({ relay }: { relay: RelayView }) {
  const turning = useTurn(relay)
  if (!relay.enabled && !needsRestartToStart(relay)) return <TurnedOff relay={relay} turning={turning} />
  return (
    <>
      <PageHeader
        title="Relay"
        description="Outbound tunnel connection, published app quotas, custom domain DNS targets, and automatic HTTPS certificates."
        actions={<HeaderActions relay={relay} />}
      />
      <Connection relay={relay} notes={turning.notes} />
      {relay.enabled && (
        <>
          <Usage relay={relay} />
          <Apps relay={relay} />
        </>
      )}
      <Identity relay={relay} />
      {relay.enabled && (
        <>
          <Certificates relay={relay} />
          <Dns relay={relay} />
        </>
      )}
      <Settings relay={relay} turning={turning} />
    </>
  )
}

export function Relay() {
  const relay = useDb().admin?.relay
  return relay ? <Enrolled relay={relay} /> : <TurnedOff relay={null} />
}
