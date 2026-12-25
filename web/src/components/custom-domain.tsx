import { cn } from "cn"
import { CheckCircle2Icon, CloudIcon, GlobeIcon, LockIcon, PauseIcon, PlayIcon, RefreshCwIcon, ShieldCheckIcon, SparklesIcon, Trash2Icon } from "lucide-react"
import * as React from "react"

import { asciiDomain, customDomainProblem, isUnder, wwwAlias } from "@shared/domains"
import { domainErrorText, RELAY_SETTING_LABELS, wwwErrorText } from "@shared/wording"
import { CloudflareSetup } from "@/components/cloudflare-setup"
import { DnsRecordHeader, DnsRecordRow } from "@/components/dns-records"
import { FieldBlock } from "@/components/editors"
import { pauseDomain, UpgradeButton, UpgradeLink } from "@/components/relay"
import { Callout, CopyButton, Mono, RowButton, StatusPill, toastResult } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"
import { Switch } from "@/components/ui/switch"
import { useBusy } from "@/hooks/use-busy"
import { checkSiteDomain, removeSiteDomain, resumeSiteDomain, saveSite, setSiteDomain, siteDomainRecords } from "@/lib/actions"
import type { Result } from "@/lib/api"
import { fullTime, plural, relTime } from "@/lib/format"
import { domainLimitReached, domainStatus, hasPlan, isChecking, isDomainOn, planLabel, wwwStatus } from "@/lib/relay"
import { confirm, useDb, useStore } from "@/lib/store"
import { toast } from "@/lib/toast"
import type { CustomDomain, DomainRecords, HostingRelay, ObservedDns, WebSite } from "@/lib/types"
import { isLikelyApex, specOf } from "@/lib/web"

type Preview = { domain: string; dns: DomainRecords }

function useNewRecords(siteId: string, domain: string | null, www: boolean): { problem: string | null; preview: Preview | null } {
  const [answer, setAnswer] = React.useState<{ domain: string; www: boolean; result: Result<Preview> } | null>(null)
  React.useEffect(() => {
    if (!domain) return
    const stop = new AbortController()
    const timer = setTimeout(async () => {
      const result = await siteDomainRecords(siteId, domain, www, stop.signal)
      if (!stop.signal.aborted) setAnswer({ domain, www, result })
    }, 300)
    return () => {
      clearTimeout(timer)
      stop.abort()
    }
  }, [siteId, domain, www])
  if (!domain || !answer) return { problem: null, preview: null }
  const { result } = answer
  const isCurrent = answer.domain === domain && answer.www === www
  return { problem: isCurrent && !result.ok ? result.error : null, preview: result.ok ? result.value : null }
}

function CaaRows({ domain, dns, hasCname }: { domain: string; dns: DomainRecords; hasCname: boolean }) {
  const parent = domain.slice(domain.indexOf(".") + 1)
  return dns.caaIdentities.map((identity) => (
    <DnsRecordRow
      key={identity}
      type="CAA"
      name={domain}
      value={`0 issue "${identity}${dns.acmeAccountUri ? `; accounturi=${dns.acmeAccountUri}` : ""}"`}
      note={
        <>
          Allows the Relay's certificate authority, which the CAA records of your domain block now.
          {hasCname &&
            ` A name with a CNAME record can't have a CAA record, so point ${domain} at the Relay with A or AAAA records instead.${
              parent.includes(".") ? ` Or add this record to ${parent}, if that domain is yours, and keep the CAA records that are already there.` : ""
            }`}
        </>
      }
    />
  ))
}

function RecordsTable({ domain, dns, www, needsCaa, hasCname }: Preview & { www: boolean; needsCaa: boolean; hasCname: boolean }) {
  const { cnameTarget, ipv4, ipv6, txt } = dns
  const ips = [...ipv4, ...ipv6]
  const isAppsDomain = domain === useDb().webHosting.baseDomain
  const useCname = !!cnameTarget && !isLikelyApex(domain) && !isAppsDomain
  return (
    <div className="overflow-hidden rounded-xl border bg-card">
      {isAppsDomain && (
        <ul className="list-disc space-y-1 border-b py-2.5 pr-3 pl-7 text-xs [overflow-wrap:anywhere] text-muted-foreground">
          <li>
            <Mono>{domain}</Mono> needs records of its own, because the wildcard record <Mono>*.{domain}</Mono> doesn't cover it.
          </li>
          <li>Don't use a CNAME record for it: that can stop the other apps from getting HTTPS certificates.</li>
          <li>
            If the other apps have no <Mono>*.{domain}</Mono> record yet and rely on the wildcard of a domain above it, such as <Mono>*.example.net</Mono> for{" "}
            <Mono>apps.example.net</Mono>, add one first. The records below stop that wildcard from working for them.
          </li>
          <li>Records for email (MX, SPF and DKIM) can stay as they are.</li>
        </ul>
      )}
      <DnsRecordHeader />
      <ul aria-label="DNS records" className="divide-y">
        <DnsRecordRow
          type="TXT"
          name={txt.name}
          value={txt.value}
          note="Required ownership proof. Keep this record in place so HTTPS certificates renew smoothly."
        />
        {useCname ? (
          <DnsRecordRow
            type="CNAME"
            name={domain}
            value={cnameTarget}
            note={`Recommended for subdomains.${ips.length ? ` If your DNS provider doesn't allow a CNAME record here, point the name to ${ips.join(" and ")} with ${ipv6.length ? "A and AAAA" : "A"} records instead.` : ""}`}
          />
        ) : (
          <>
            {ipv4.map((ip) => (
              <DnsRecordRow key={ip} type="A" name={domain} value={ip} />
            ))}
            {ipv6.map((ip) => (
              <DnsRecordRow key={ip} type="AAAA" name={domain} value={ip} />
            ))}
            {cnameTarget && (
              <DnsRecordRow
                type="ALIAS"
                name={domain}
                value={cnameTarget}
                note={
                  ips.length
                    ? "If your DNS provider supports ALIAS/ANAME or CNAME flattening at the root, use this instead of A/AAAA records."
                    : `This Relay has no fixed addresses, so your DNS provider must support ALIAS/ANAME or CNAME flattening for ${domain}. If it doesn't, ${isAppsDomain ? "move the domain to one that does" : "use a subdomain instead"}.`
                }
              />
            )}
          </>
        )}
        {www && (
          <DnsRecordRow
            type="CNAME"
            name={wwwAlias(domain)}
            value={domain}
            note="Optional redirect from www to your main domain. No second TXT record needed."
          />
        )}
        {needsCaa && <CaaRows domain={domain} dns={dns} hasCname={hasCname} />}
      </ul>
      {!cnameTarget && !ips.length && (
        <p className="border-t bg-amber-500/10 px-3 py-2.5 text-xs text-amber-900 dark:text-amber-200">
          The Relay hasn't said yet where the domain should point. If this doesn't change, ask a System Admin to contact the Relay's operator.
        </p>
      )}
    </div>
  )
}

function Observed({ title, dns, txtMatched }: { title: string; dns: ObservedDns; txtMatched?: boolean }) {
  const ips = [...dns.a, ...dns.aaaa]
  return (
    <div className="rounded-lg border bg-muted/25 px-3 py-2.5 text-xs [overflow-wrap:anywhere]">
      <p className="mb-1.5 font-medium text-foreground">{title}</p>
      <dl className="grid gap-1 sm:grid-cols-2">
        {txtMatched !== undefined && (
          <div className="flex items-center gap-1.5">
            <dt className="text-muted-foreground">Verification TXT:</dt>
            <dd className={cn("font-medium", txtMatched ? "text-emerald-700 dark:text-emerald-400" : "text-amber-800 dark:text-amber-300")}>
              {txtMatched ? "Matched" : "Not found"}
            </dd>
          </div>
        )}
        {dns.cname && (
          <div className="flex min-w-0 gap-1.5">
            <dt className="shrink-0 text-muted-foreground">CNAME:</dt>
            <dd className="min-w-0 font-mono">{dns.cname}</dd>
          </div>
        )}
        <div className="flex min-w-0 gap-1.5 sm:col-span-2">
          <dt className="shrink-0 text-muted-foreground">Resolved IPs:</dt>
          <dd className="min-w-0 font-mono">{ips.length ? ips.join(", ") : <span className="font-sans text-muted-foreground">None found</span>}</dd>
        </div>
      </dl>
      {dns.unexpectedIps.length > 0 && (
        <p className="mt-1.5 rounded-md border border-amber-600/30 bg-amber-500/10 px-2 py-1 text-amber-900 dark:text-amber-200">
          <strong>Unexpected IPs detected:</strong> <span className="font-mono">{dns.unexpectedIps.join(", ")}</span>. Remove old DNS records that don't belong
          to your Relay.
        </p>
      )}
      {dns.caaWarning && (
        <p className="mt-1.5 rounded-md border border-rose-600/30 bg-rose-500/10 px-2 py-1 text-rose-800 dark:text-rose-200">
          <strong>Certificate authority restriction (CAA):</strong> {dns.caaWarning}
        </p>
      )}
    </div>
  )
}

const STEPS = ["1. Verify DNS", "2. Set up HTTPS", "3. Live"]
const STEP_OF: Partial<Record<CustomDomain["status"], number>> = { pending_dns: 0, provisioning_tls: 1, active: 3 }

function Stepper({ status }: { status: CustomDomain["status"] }) {
  const at = STEP_OF[status]
  if (at === undefined) return null
  return (
    <ol className="grid grid-cols-3 gap-2 text-xs" aria-label="Setup progress">
      {STEPS.map((step, i) => (
        <li
          key={step}
          aria-current={at === i ? "step" : undefined}
          className={cn(
            "flex items-center gap-1.5 rounded-lg border px-2.5 py-2 font-medium max-sm:px-2",
            i < at
              ? "border-emerald-600/25 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300"
              : i === at
                ? "border-sky-600/30 bg-sky-500/10 text-sky-800 dark:text-sky-300"
                : "bg-muted/30 text-muted-foreground",
          )}
        >
          {i < at ? (
            <CheckCircle2Icon className="size-3.5 shrink-0" aria-hidden />
          ) : i === at ? (
            <Spinner decorative className="size-3.5 shrink-0" />
          ) : (
            <span className="size-2 shrink-0 rounded-full bg-muted-foreground/40" />
          )}
          <span>
            {step}
            {i < at && <span className="sr-only"> (done)</span>}
          </span>
        </li>
      ))}
    </ol>
  )
}

function Progress({ domain, relay }: { domain: CustomDomain; relay: HostingRelay }) {
  const { status, error, message, certNotAfter, wwwError } = domain
  const www = wwwStatus(domain, relay)
  const isStopped = status === "blocked" || status === "error"
  return (
    <>
      {relay.isConnected && <Stepper status={status} />}
      {error && (
        <Callout tone={isStopped ? "rose" : "amber"} title="Domain check issue">
          {domainErrorText(error)}
          {message && ` The Relay says: ${message}`}
        </Callout>
      )}
      {status === "active" && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-600/25 bg-emerald-500/8 px-3.5 py-3 text-xs">
          <span className="flex items-center gap-1.5 font-medium text-emerald-900 dark:text-emerald-200">
            <ShieldCheckIcon className="size-4 shrink-0" aria-hidden />
            HTTPS certificate active (ECDSA P-384)
          </span>
          {certNotAfter && (
            <span className="text-muted-foreground" title={fullTime(certNotAfter)}>
              Renews automatically · expires {relTime(certNotAfter)}
            </span>
          )}
        </div>
      )}
      {www && (
        <div className="rounded-lg border bg-card px-3.5 py-2.5 text-xs [overflow-wrap:anywhere]">
          <p className="flex flex-wrap items-center gap-1.5 font-medium">
            <span className="min-w-0 font-mono">{wwwAlias(domain.unicodeDomain)}</span>
            <StatusPill {...www} />
          </p>
          <p className={cn("mt-0.5", wwwError ? "text-amber-800 dark:text-amber-300" : "text-muted-foreground")}>
            {wwwError
              ? wwwErrorText(wwwError)
              : domain.wwwStatus === "active"
                ? `Redirects to https://${domain.unicodeDomain}`
                : status === "active"
                  ? "Verifying www DNS record and HTTPS certificate independently."
                  : "Waits until the main domain is verified, then verifies www DNS independently."}
          </p>
        </div>
      )}
    </>
  )
}

function LastCheck({ domain, named }: { domain: CustomDomain; named: boolean }) {
  const { observed, observedWww, checkedAt, unicodeDomain } = domain
  return (
    <>
      {(observed || observedWww) && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center justify-between gap-x-2 text-xs text-muted-foreground">
            <h4 className="font-medium text-foreground">Last DNS check{named && ` (${unicodeDomain})`}</h4>
            {checkedAt && <span title={fullTime(checkedAt)}>Checked {relTime(checkedAt)}</span>}
          </div>
          {observed && <Observed title={unicodeDomain} dns={observed} txtMatched={observed.txtMatched} />}
          {observedWww && <Observed title={wwwAlias(unicodeDomain)} dns={observedWww} />}
        </div>
      )}
      {isChecking(domain) && (
        <p className="text-xs text-muted-foreground">
          The Relay checks again by itself every few minutes, for up to 7 days. Changes in DNS can take an hour or longer to show up.
        </p>
      )}
    </>
  )
}

function LimitCallout({ heir }: { heir: string }) {
  const limit = domainLimitReached(useDb())
  const [, run] = useBusy()
  if (!limit) return null
  return (
    <Callout
      tone="amber"
      title={`Custom domain limit reached (${limit.active} of ${limit.limit})`}
      action={<UpgradeButton url={limit.upgradeUrl} label="Upgrade" />}
    >
      <p>
        {limit.mine.length
          ? "Pause another custom domain first to free a slot:"
          : "Ask a Workspace Admin or System Admin to pause another custom domain first."}
      </p>
      {limit.mine.length > 0 && (
        <ul className="mt-2 space-y-1.5">
          {limit.mine.map((one) => (
            <li key={one.siteId} className="flex items-center justify-between gap-2 rounded-md border bg-background/70 px-2.5 py-1.5 text-xs">
              <span className="min-w-0">
                <span className="font-mono font-medium">{one.domain}</span>{" "}
                <span className="text-muted-foreground">
                  ({one.app} · {one.workspace})
                </span>
              </span>
              <RowButton
                type="button"
                size="xs"
                variant="outline"
                heir={heir}
                aria-label={`Pause ${one.domain}`}
                onClick={() => void run(() => pauseDomain(one.siteId, one.domain, one.app))}
              >
                <PauseIcon /> Pause
              </RowButton>
            </li>
          ))}
        </ul>
      )}
      {limit.others > 0 && (
        <p className="mt-1.5 text-xs">
          +{limit.others} active custom {limit.others === 1 ? "domain" : "domains"} in workspaces you don't administer.
        </p>
      )}
    </Callout>
  )
}

function useRemove(site: WebSite) {
  const [, run] = useBusy()
  return (domain: CustomDomain, onRemoved?: () => void) =>
    run(async () => {
      const ok = await confirm({
        title: `Remove ${domain.unicodeDomain}?`,
        description:
          "Visitors will no longer reach this app through this custom domain, and its edge HTTPS certificate will be removed. The default app address keeps working. DNS records aren't deleted automatically; you'll see which ones to delete next.",
        confirmText: "Remove domain",
        destructive: true,
      })
      if (ok && toastResult(await removeSiteDomain(site.id), "Custom domain removed")) onRemoved?.()
    })
}

function OldRecords({ domain, onDismiss }: { domain: CustomDomain; onDismiss: () => void }) {
  const { webSites, webHosting } = useDb()
  const { domain: name, dns, wwwRedirect } = domain
  const used = webSites.flatMap(({ relay }) => relay?.customDomain ?? [])
  const isUsed = (host: string) =>
    (!!webHosting.baseDomain && isUnder(host, webHosting.baseDomain)) ||
    used.some((other) => host === other.domain || (other.wwwRedirect && host === wwwAlias(other.domain)))
  const targets = [dns.cnameTarget, ...dns.ipv4, ...dns.ipv6].filter((target) => target !== null)
  const rows = [
    ...(used.some((other) => other.domain === name) ? [] : [{ name: dns.txt.name, what: `TXT · ${dns.txt.value}` }]),
    ...(isUsed(name) ? [] : [{ name, what: `CNAME, A or AAAA · points to ${targets.join(", ") || "the Relay"}` }]),
    ...(wwwRedirect && !isUsed(wwwAlias(name)) ? [{ name: wwwAlias(name), what: `CNAME, A or AAAA · points to ${name} or the Relay` }] : []),
  ]
  if (!rows.length) return null
  return (
    <Callout
      tone="amber"
      title={rows.length === 1 ? `Delete the old DNS record for ${rows[0]!.name}` : `Delete the old DNS records for ${domain.unicodeDomain}`}
      action={
        <Button type="button" size="sm" variant="outline" onClick={onDismiss}>
          Dismiss
        </Button>
      }
    >
      <p>hortus can't delete DNS records for you. At your DNS provider, delete the ones that match:</p>
      <ul aria-label="Old DNS records" className="mt-1.5 space-y-1.5 text-xs">
        {rows.map((row) => (
          <li key={row.name}>
            <span className="flex items-center gap-1">
              <span className="min-w-0 font-mono font-medium break-all">{row.name}</span>
              <CopyButton text={row.name} label={`Copy ${row.name}`} className="size-6" />
            </span>
            {row.what}
          </li>
        ))}
      </ul>
    </Callout>
  )
}

type OnReplaced = (domain: CustomDomain) => void

function SavedDomain({ site, why, heir, onReplaced }: { site: WebSite; why: string; heir: string; onReplaced: OnReplaced }) {
  const remove = useRemove(site)
  const domain = site.relay?.customDomain
  if (!domain) return null
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/30 px-3.5 py-2.5 text-sm">
      <div className="min-w-0 [overflow-wrap:anywhere]">
        <span className="font-mono font-medium">{domain.unicodeDomain}</span> <span className="ml-1 text-xs text-muted-foreground">{why}</span>
      </div>
      <RowButton
        variant="outline"
        size="sm"
        heir={heir}
        aria-label={`Remove ${domain.unicodeDomain}`}
        onClick={() => void remove(domain, () => onReplaced(domain))}
      >
        <Trash2Icon /> Remove
      </RowButton>
    </div>
  )
}

function gateOf(site: WebSite, relay: HostingRelay | null, baseDomain: string | null): { callout: React.ReactNode; why: string } | null {
  if (site.visibility === "private") {
    return {
      why: "Saved (paused while Private)",
      callout: (
        <Callout icon={<LockIcon />} title="Available on public apps only">
          Private apps stay end-to-end encrypted directly between visitors and your server
          {baseDomain && (
            <>
              {" "}
              on{" "}
              <Mono>
                {site.subdomain}.{baseDomain}
              </Mono>
            </>
          )}
          , so custom domains aren't supported while the app is Private.
        </Callout>
      ),
    }
  }
  if (!baseDomain) {
    return {
      why: "Saved (web hosting is off)",
      callout: (
        <Callout tone="amber" title="Web hosting is turned off">
          Custom domains can't be added or verified while web hosting is turned off on this server.
        </Callout>
      ),
    }
  }
  if (!relay?.isOn) {
    return {
      why: "Saved (not reachable without a Relay)",
      callout: (
        <Callout title="Requires a connected Relay">
          Custom domains with automatic HTTPS and edge routing are available when this hortus server is connected to a Relay.
        </Callout>
      ),
    }
  }
  const why = "Paused — your app stays online at its default address"
  if (!relay.servesPublicApps) {
    return {
      why,
      callout: (
        <Callout title="Public edge delivery is off">
          Public apps reach this server in encrypted passthrough mode only (no public edge routing), so per-app custom domains aren't available. A System Admin
          can turn on “{RELAY_SETTING_LABELS.publicApps}” in the Relay settings, if the Relay offers it.
        </Callout>
      ),
    }
  }
  if (!relay.servesCustomDomains) {
    return {
      why,
      callout: <Callout title="Not supported by connected Relay">Your connected Relay serves public apps, but doesn't offer custom domains.</Callout>,
    }
  }
  if (relay.plan.customDomains) return null
  const isFree = relay.plan.name === "free"
  const { upgradeUrl } = relay.plan
  return {
    why,
    callout: (
      <Callout
        tone="amber"
        icon={<SparklesIcon />}
        title={isFree ? "0 of 0 custom domains — Free plan" : "Custom domains unavailable on this Relay"}
        action={<UpgradeButton url={upgradeUrl} variant="default" />}
      >
        {isFree
          ? `Your Relay's Free plan includes ${plural(relay.usage.apps.limit, "published app")} at the default address, and 0 custom domains.`
          : "This Relay does not currently allow custom domains."}
        {upgradeUrl && " Upgrade your Relay plan to connect your own domains."}
      </Callout>
    ),
  }
}

async function verify(site: WebSite) {
  if (!toastResult(await checkSiteDomain(site.id))) return
  const domain = useStore.getState().snapshot?.webSites.find(({ id }) => id === site.id)?.relay?.customDomain
  if (!domain) return
  const { status, error, unicodeDomain } = domain
  if (error) toast.message("DNS check found an issue — see details below")
  else if (status === "active") toast.success(`${unicodeDomain} is verified and HTTPS is active`)
  else toast.message(status === "provisioning_tls" ? `${unicodeDomain} is verified. HTTPS is being set up.` : "DNS isn't ready yet — see details below")
}

function WwwAddress({ site, base, heir }: { site: WebSite; base: string; heir: string }) {
  const db = useDb()
  const [isChanging, run] = useBusy()
  const www = wwwAlias(base)
  const holder = db.webSites.find(({ subdomain }) => subdomain === "www")
  const saved = site.relay?.customDomain
  const isSaved = saved?.domain === base
  const isLive = isSaved && site.enabled && saved.status === "active"
  if (holder?.id === site.id) {
    return (
      <Callout title={`This app already has the address ${www}`}>
        {isLive ? "The app answers at both names" : `Once ${base} works, the app will answer at both names`}. Search engines are asked to index only {base}.
      </Callout>
    )
  }
  if (holder) {
    const workspace = holder.workspaceId === site.workspaceId ? null : db.workspaces.find(({ id }) => id === holder.workspaceId)
    const app = `“${holder.name}”${workspace ? ` in ${workspace.name}` : ""}`
    return (
      <Callout title={`${www} belongs to ${app}`}>
        Visitors to {www} don't reach this app. To use that name here, the address of {app} has to change first.
      </Callout>
    )
  }
  const current = `${site.subdomain}.${base}`
  const change = () =>
    run(async () => {
      const ok = await confirm({
        title: `Change this app's address to ${www}?`,
        description: `${isLive ? "The" : `Once ${base} works, the`} app will answer at both names. Links to its current address, ${current}, stop working.`,
        confirmText: "Change address",
      })
      const latest = useStore.getState().snapshot?.webSites.find(({ id }) => id === site.id)
      if (ok && latest)
        toastResult(
          await saveSite(latest.workspaceId, latest.id, { ...specOf(latest), enabled: latest.enabled, subdomain: "www" }),
          `Address changed to ${www}`,
        )
    })
  return (
    <Callout
      title={`Want ${www} to work too?`}
      action={
        isSaved && (
          <RowButton type="button" size="sm" variant="outline" heir={heir} aria-busy={isChanging} onClick={() => void change()}>
            Use www as address
          </RowButton>
        )
      }
    >
      {isSaved
        ? `Change this app's address from ${current} to ${www}, so that it answers at both names.`
        : `Save ${base} first. Then you can change this app's address to ${www}, so that it answers at both names.`}
    </Callout>
  )
}

function whyNoCloudflare(site: WebSite, relay: HostingRelay, domain: CustomDomain | null | undefined, isSaved: boolean, isFull: boolean): string | null {
  if (!domain || !isSaved) return "Save your domain above first. Then hortus can add the records for you."
  if (!site.enabled) return "Turn this app on first. Then hortus can add the records for you."
  if (!relay.isConnected) return "Available once the Relay is connected again."
  if (domain.status === "blocked") return "Unavailable while this domain is blocked by the Relay."
  if (isDomainOn(domain.status)) return null
  if (isFull) return "Your custom domain limit is reached. Pause another custom domain, then activate this one."
  return "Activate this domain first. Then hortus can add the records for you."
}

type EditorProps = { site: WebSite; relay: HostingRelay; reminder: string; onReplaced: OnReplaced; onCloudflare: (domain: CustomDomain) => void }

function DomainEditor({ site, relay, reminder, onReplaced, onCloudflare }: EditorProps) {
  const db = useDb()
  const id = React.useId()
  const domain = site.relay?.customDomain
  const [typed, setTyped] = React.useState(domain?.unicodeDomain ?? "")
  const [wantsWww, setWww] = React.useState(domain?.wwwRedirect ?? false)
  const [isSaving, save] = useBusy()
  const [isVerifying, check] = useBusy()
  const [, act] = useBusy()
  const remove = useRemove(site)
  const recordsTitle = React.useRef<HTMLHeadingElement>(null)

  const name = typed.trim()
  const ascii = asciiDomain(typed)
  const startsWithWww = !!ascii?.startsWith("www.")
  const base = db.webHosting.baseDomain
  const isAppsDomain = !!ascii && ascii === base
  const names = { console: new URL(db.consoleUrl).hostname, web: base, relay: null }
  const savedProblem = domain && customDomainProblem(domain.domain, false, names)
  const isLeftoverWww = !!domain?.wwwRedirect && ascii === domain.domain && !savedProblem && !!customDomainProblem(ascii, true, names)
  const www = wantsWww && !startsWithWww && (!isAppsDomain || isLeftoverWww)
  const invalid = name ? customDomainProblem(typed, www && !isLeftoverWww, names) : null
  const suggestsBase =
    !!base &&
    !isAppsDomain &&
    !hasPlan(relay.plan) &&
    !customDomainProblem(base, false, names) &&
    !db.webSites.some((other) => other.id !== site.id && other.relay?.customDomain?.domain === base)
  const isSaved = !!domain && ascii === domain.domain && www === domain.wwwRedirect
  const isNew = !!name && !invalid && !isSaved
  const { problem: refusal, preview } = useNewRecords(site.id, isNew ? ascii : null, www)
  const problem = invalid ?? refusal
  const shown = isNew ? preview : domain && !savedProblem ? { domain: domain.domain, dns: domain.dns } : null
  const shownName = domain?.domain === shown?.domain ? domain?.unicodeDomain : name

  const isOn = !!domain && isDomainOn(domain.status)
  const { active, limit } = relay.usage.customDomains
  const isFull = active >= limit && !isOn
  const canVerify = isOn && site.enabled && relay.isConnected
  const label = planLabel(relay.plan)
  const isWwwRight = !www || !domain?.observedWww?.caaWarning
  const needsCaa = isSaved && (domain.error === "caa_forbidden" || domain.wwwError === "caa_forbidden" || !!domain.observed?.caaWarning || !isWwwRight)

  const noCloudflare = whyNoCloudflare(site, relay, domain, isSaved, isFull)
  const canActivate = !!domain && isSaved && !isOn && !isFull && !savedProblem && site.enabled && relay.isConnected && domain.status !== "blocked"

  const submit = (e: React.FormEvent) => {
    e.preventDefault()
    void save(async () => {
      const isReplaced = domain && domain.domain !== ascii
      if (
        isReplaced &&
        isOn &&
        !(await confirm({
          title: `Replace ${domain.unicodeDomain}?`,
          description: `${domain.unicodeDomain} stops leading to this app now. The new domain works once its DNS records are in place.`,
          confirmText: "Replace",
          destructive: true,
        }))
      )
        return
      const done = !site.enabled
        ? "Custom domain saved (paused while app is off)"
        : domain && !isReplaced && isOn
          ? www
            ? "www redirect enabled — waiting for DNS verification"
            : "www redirect turned off"
          : "Custom domain saved — waiting for DNS verification"
      if (!toastResult(await setSiteDomain(site.id, { domain: name, wwwRedirect: www }), done)) return
      if (domain && (isReplaced || (domain.wwwRedirect && !www))) {
        onReplaced(domain)
        document.getElementById(reminder)?.focus()
      } else recordsTitle.current?.focus()
    })
  }
  const pause = () => act(() => pauseDomain(site.id, domain!.unicodeDomain, site.name))
  const activate = () => act(async () => void toastResult(await resumeSiteDomain(site.id), "Custom domain activated — verifying DNS"))

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/25 px-3.5 py-2 text-xs">
        <span className="text-muted-foreground">
          Custom domains:{" "}
          <strong className="font-medium text-foreground">
            {active} of {limit}
          </strong>
          {label && ` · ${label}`}
        </span>
        {isFull && <UpgradeLink url={relay.plan.upgradeUrl} />}
      </div>

      <form onSubmit={submit} className="space-y-4">
        <FieldBlock
          label="Domain name"
          htmlFor={`${id}-domain`}
          hint={`Enter a root domain (acme.dev) or subdomain (status.acme.dev).${suggestsBase ? ` One app can also use ${base} itself.` : ""} One custom domain per public app.`}
          error={problem}
        >
          <Input
            id={`${id}-domain`}
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            placeholder="status.yourdomain.com"
            className="font-mono text-[0.8125rem]"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
          />
        </FieldBlock>
        <div className="flex items-start justify-between gap-4 rounded-lg border px-3 py-2.5">
          <div className="min-w-0 text-sm [overflow-wrap:anywhere]">
            <label htmlFor={`${id}-www`} className="font-medium">
              Redirect {name && !startsWithWww ? wwwAlias(name) : "www.<domain>"} → {name || "<domain>"}
            </label>
            <p id={`${id}-www-hint`} className="text-xs text-muted-foreground">
              {startsWithWww
                ? "Unavailable when your primary domain already starts with www."
                : isLeftoverWww
                  ? `This server now uses ${wwwAlias(ascii)} itself, so the redirect no longer works. ${wantsWww ? "Turn it off, then select “Update domain”." : "Select “Update domain” to save this change."}`
                  : isAppsDomain
                    ? `Unavailable because ${wwwAlias(base!)} is an app address on this server.`
                    : "Permanent redirect handled automatically at the Relay edge with its own HTTPS certificate. Missing www DNS never blocks your main domain."}
            </p>
          </div>
          <Switch
            id={`${id}-www`}
            checked={www}
            disabled={!name || startsWithWww || (isAppsDomain && !isLeftoverWww)}
            onCheckedChange={setWww}
            aria-describedby={`${id}-www-hint`}
          />
        </div>
        {isAppsDomain && !startsWithWww && !problem && <WwwAddress site={site} base={base!} heir={`${id}-domain`} />}
        {!site.enabled && (
          <Callout title="App is turned off">
            {domain && !isOn
              ? "The custom domain works only while the app is turned on. Turn the app on to activate and verify it."
              : "You can save your domain name now, then turn this app on to activate and verify its custom domain."}
          </Callout>
        )}
        {site.enabled && !relay.isConnected && (
          <Callout tone="amber" title="Relay is disconnected">
            DNS verification is unavailable while the Relay is offline. hortus keeps trying to connect by itself; verify DNS once it is back.
          </Callout>
        )}
        {isFull && <LimitCallout heir={`${id}-domain`} />}
        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" size="sm" aria-busy={isSaving} disabled={!name || !!problem || isSaved || isFull}>
            {domain ? "Update domain" : "Save custom domain"}
          </Button>
          {domain && (isOn || site.enabled) && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!isOn && (isFull || !isSaved || !!savedProblem)}
              onClick={() => void (isOn ? pause() : activate())}
            >
              {isOn ? <PauseIcon /> : <PlayIcon />} {isOn ? "Pause domain" : "Activate domain"}
            </Button>
          )}
          {domain && (
            <RowButton
              type="button"
              variant="ghost"
              size="sm"
              className="ml-auto text-muted-foreground hover:text-destructive"
              heir={reminder}
              onClick={() =>
                void remove(domain, () => {
                  onReplaced(domain)
                  setTyped("")
                  setWww(false)
                })
              }
            >
              <Trash2Icon /> Remove
            </RowButton>
          )}
        </div>
      </form>

      {domain && (
        <div className="space-y-3 border-t pt-4 empty:hidden">
          <Progress domain={domain} relay={relay} />
        </div>
      )}

      {shown && (
        <section aria-labelledby={`${id}-records`} className="space-y-3 border-t pt-4">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border px-3.5 py-3">
            <div className="min-w-0 flex-1 basis-60">
              <h3 className="flex items-center gap-1.5 text-sm font-medium">
                <CloudIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden /> Is your DNS on Cloudflare?
              </h3>
              <p id={`${id}-cloudflare`} className="mt-0.5 text-xs text-muted-foreground">
                {noCloudflare ?? "Let hortus add the records for you with a one-time API token. You review every change first."}
              </p>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!!noCloudflare && !canActivate}
              aria-describedby={`${id}-cloudflare`}
              onClick={() => (canActivate ? void activate() : onCloudflare(domain!))}
            >
              {canActivate ? "Activate" : "Set up with Cloudflare"}
            </Button>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 flex-1 basis-60">
              <h3 ref={recordsTitle} id={`${id}-records`} tabIndex={-1} className="text-sm font-semibold outline-none">
                DNS records to add
              </h3>
              <p className="text-xs text-muted-foreground">
                Or add these records yourself at any DNS provider. Ownership verification is derived from this server's key — ready to configure right away.
              </p>
            </div>
            {canVerify && (
              <Button type="button" size="sm" variant="outline" aria-busy={isVerifying} disabled={!isSaved} onClick={() => void check(() => verify(site))}>
                {isVerifying ? <Spinner decorative className="size-3.5" /> : <RefreshCwIcon />} Verify DNS now
              </Button>
            )}
          </div>
          {canVerify && isNew && !problem && (
            <p className="text-xs [overflow-wrap:anywhere] text-amber-800 dark:text-amber-300">
              Click <strong>Update domain</strong> above to save {ascii === domain.domain ? "your changes" : <Mono>{name}</Mono>} before verifying DNS.
            </p>
          )}
          {shownName !== shown.domain && (
            <p className="text-xs [overflow-wrap:anywhere] text-muted-foreground">
              In DNS, {shownName} is written <Mono>{shown.domain}</Mono>.
            </p>
          )}
          <RecordsTable {...shown} www={www && !customDomainProblem(shown.domain, true, names)} needsCaa={needsCaa} hasCname={!!domain?.observed?.cname} />
          <Callout tone="sky" title="Adding records in Cloudflare yourself? Turn Proxy OFF (DNS only)">
            Set the cloud icon to <strong>DNS only (grey cloud)</strong> for these records. Proxying traffic hides your DNS records and blocks automatic HTTPS
            certificate verification with your Relay.
          </Callout>
          {domain && <LastCheck domain={domain} named={!isSaved} />}
          <p className="text-xs [overflow-wrap:anywhere] text-muted-foreground">
            Your default address (
            <Mono>
              {site.subdomain}.{db.webHosting.baseDomain}
            </Mono>
            ) stays online for previews and webhooks, marked not to be indexed so search engines index only <Mono>{shownName}</Mono>.
          </p>
        </section>
      )}
    </>
  )
}

export function CustomDomainPanel({ site, onClose }: { site: WebSite; onClose: () => void }) {
  const { relay, baseDomain } = useDb().webHosting
  const doneId = React.useId()
  const domain = site.relay?.customDomain
  const status = domain && domainStatus(domain, relay)
  const www = domain && wwwStatus(domain, relay)
  const gate = gateOf(site, relay, baseDomain)
  const reminder = React.useId()
  const [old, setOld] = React.useState<CustomDomain | null>(null)
  const [cloudflare, setCloudflare] = React.useState<CustomDomain | null>(null)
  const dismiss = () => {
    setOld(null)
    document.getElementById(doneId)?.focus()
  }
  return (
    <>
      <DialogHeader className="border-b px-5 py-4">
        <DialogTitle className="flex flex-wrap items-center gap-2 pr-6">
          <GlobeIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          <span className="min-w-0 [overflow-wrap:anywhere]">Custom domain · {site.name}</span>
          {status && <StatusPill {...status} />}
        </DialogTitle>
        <DialogDescription>
          {site.visibility === "private"
            ? "Custom domains are available for public apps."
            : "Serve this public app on your own domain with automatic HTTPS, HTTP/3, and edge caching."}
        </DialogDescription>
        <p role="status" className="sr-only">
          {domain && status && `${domain.unicodeDomain}: ${status.label}.`}
          {domain && www && ` ${wwwAlias(domain.unicodeDomain)}: ${www.label}.`}
        </p>
      </DialogHeader>
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-4">
        <div id={reminder} role="group" aria-label="Old DNS records to delete" tabIndex={-1} className="outline-none empty:absolute">
          {old && <OldRecords domain={old} onDismiss={dismiss} />}
        </div>
        {gate ? (
          <div className="space-y-3">
            {gate.callout}
            <SavedDomain site={site} why={gate.why} heir={reminder} onReplaced={setOld} />
          </div>
        ) : (
          <DomainEditor site={site} relay={relay!} reminder={reminder} onReplaced={setOld} onCloudflare={setCloudflare} />
        )}
      </div>
      <DialogFooter className="m-0 border-t px-5 py-3">
        <Button id={doneId} variant="outline" onClick={onClose}>
          Done
        </Button>
      </DialogFooter>
      {cloudflare && <CloudflareSetup site={site} domain={cloudflare} onClose={() => setCloudflare(null)} />}
    </>
  )
}
