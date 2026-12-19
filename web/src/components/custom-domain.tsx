import { cn } from "cn"
import { CheckIcon, RotateCwIcon, Trash2Icon } from "lucide-react"
import * as React from "react"

import { asciiDomain, customDomainProblem, wwwAlias } from "@shared/domains"
import { DialogForm, FieldBlock } from "@/components/editors"
import { Callout, CopyButton, Mono, StatusPill, toastResult } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"
import { Switch } from "@/components/ui/switch"
import { useBusy } from "@/hooks/use-busy"
import { checkSiteDomain, removeSiteDomain, resumeSiteDomain, setSiteDomain } from "@/lib/actions"
import type { Result } from "@/lib/api"
import { relTime } from "@/lib/format"
import { canTurnBackOn, domainStatus, isAccepted, isChecking, wwwStatus } from "@/lib/relay"
import { confirm, useDb } from "@/lib/store"
import type { CustomDomain, ObservedDns, WebSite } from "@/lib/types"

function DomainForm({ site, onSaved, onCancel }: { site: WebSite; onSaved: () => void; onCancel: () => void }) {
  const db = useDb()
  const id = React.useId()
  const current = site.relay?.customDomain
  const [typed, setTyped] = React.useState(current?.unicodeDomain ?? "")
  const [www, setWww] = React.useState(current?.wwwRedirect ?? false)
  const names = { console: new URL(db.consoleUrl).hostname, web: db.webHosting.baseDomain, relay: null }
  const problem = customDomainProblem(typed, www, names)
  const domain = asciiDomain(typed)
  const example = problem ? "mybrand.com" : typed.trim().toLowerCase()
  const save = async () => {
    const replaces = current && current.domain !== domain
    if (
      replaces &&
      !(await confirm({
        title: `Replace ${current.unicodeDomain}?`,
        description: `${current.unicodeDomain} stops leading to this app now. The new domain works once its DNS records are in place.`,
        confirmText: "Replace",
        destructive: true,
      }))
    )
      return null
    return setSiteDomain(site.id, { domain: typed.trim(), wwwRedirect: www })
  }
  return (
    <DialogForm
      title={current ? `Change the domain of ${site.name}` : `Use your own domain for ${site.name}`}
      description={`Visitors open the app at a domain that you own, as well as at ${site.subdomain}.${db.webHosting.baseDomain}. You need access to the domain's DNS settings.`}
      submitLabel={current ? "Save" : "Continue"}
      errorTitle="Could not save the domain"
      canSubmit={!problem}
      save={save}
      onSaved={onSaved}
      onCancel={onCancel}
    >
      <FieldBlock label="Domain" htmlFor={`${id}-domain`} hint="Such as mybrand.com or app.mybrand.com." error={typed.trim() ? problem : null}>
        <Input
          id={`${id}-domain`}
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          placeholder="app.mybrand.com"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
        />
      </FieldBlock>
      <div className="flex items-start justify-between gap-4 rounded-lg border px-3 py-2.5">
        <div className="min-w-0 text-sm">
          <label htmlFor={`${id}-www`} className="font-medium">
            Redirect from www
          </label>
          <p id={`${id}-www-hint`} className="text-xs [overflow-wrap:anywhere] text-muted-foreground">
            Visitors of {wwwAlias(example)} are sent to {example}.
          </p>
        </div>
        <Switch id={`${id}-www`} checked={www} onCheckedChange={setWww} aria-describedby={`${id}-www-hint`} />
      </div>
      <p className="text-xs text-muted-foreground">
        The relay serves custom domains, so its operator can read what visitors and the app send each other, as with every app that is open to anyone.
      </p>
    </DialogForm>
  )
}

type DnsRecord = { type: string; name: string; value: string }

function RecordCard({ type, name, value }: DnsRecord) {
  return (
    <dl className="grid grid-cols-[3rem_minmax(0,1fr)_auto] items-center gap-x-2 rounded-lg border bg-muted/40 py-1.5 pr-1.5 pl-3 text-xs">
      <dt className="text-muted-foreground">Type</dt>
      <dd className="col-span-2 flex h-7 items-center font-mono font-medium">{type}</dd>
      <dt className="text-muted-foreground">Name</dt>
      <dd className="font-mono break-all">{name}</dd>
      <dd>
        <CopyButton text={name} label={`Copy the name of the ${type} record for ${name}`} />
      </dd>
      <dt className="text-muted-foreground">Value</dt>
      <dd className="font-mono break-all">{value}</dd>
      <dd>
        <CopyButton text={value} label={`Copy the value of the ${type} record for ${name}`} />
      </dd>
    </dl>
  )
}

function Found({ isRight, children }: { isRight: boolean; children: React.ReactNode }) {
  return (
    <p className="flex items-start gap-1.5 text-xs [overflow-wrap:anywhere]">
      {isRight && <CheckIcon className="mt-0.5 size-3 shrink-0 text-emerald-700 dark:text-emerald-400" aria-hidden />}
      <span className={isRight ? "text-emerald-800 dark:text-emerald-300" : "text-amber-800 dark:text-amber-300"}>{children}</span>
    </p>
  )
}

const NOT_CHECKED = <p className="text-xs text-muted-foreground">Not checked yet.</p>

type TargetProps = {
  name: string
  why: string
  dns: CustomDomain["dns"]
  observed: ObservedDns | null
  status: CustomDomain["status"] | CustomDomain["wwwStatus"]
  error: CustomDomain["error"]
}

function TargetFound({ name, dns, observed, status, error }: TargetProps & { observed: ObservedDns }) {
  const ours = [...dns.ipv4, ...dns.ipv6]
  const found = [...observed.a, ...observed.aaaa]
  const isWrong = error === "dns_target_mismatch" || error === "dns_mixed_ips"
  const isLeftOpen = !isWrong && !isAccepted(status) && !observed.unexpectedIps.length && ours.length > 0
  const strangers = isLeftOpen ? found.filter((ip) => !ours.includes(ip)) : observed.unexpectedIps
  if (!isWrong && !strangers.length && (isAccepted(status) || found.length > 0)) {
    return <Found isRight>Found in DNS: {name} leads to the relay.</Found>
  }
  if (!found.length && !strangers.length) {
    return <Found isRight={false}>{observed.cname ? `In DNS, ${name} leads to ${observed.cname}, which has no address.` : "Not in DNS yet."}</Found>
  }
  return (
    <Found isRight={false}>
      {strangers.length > 0 && strangers.length < found.length
        ? `In DNS, ${name} also leads to ${strangers.join(", ")}. Remove that, so that only the relay is left.`
        : `In DNS, ${name} leads to ${[observed.cname, ...(strangers.length ? strangers : found)].filter(Boolean).join(", ")} instead of the relay.`}
    </Found>
  )
}

function Target(props: TargetProps) {
  const { name, dns, observed, why } = props
  const cname = dns.cnameTarget && <RecordCard type="CNAME" name={name} value={dns.cnameTarget} />
  const addresses = [
    ...dns.ipv4.map((value) => <RecordCard key={value} type="A" name={name} value={value} />),
    ...dns.ipv6.map((value) => <RecordCard key={value} type="AAAA" name={name} value={value} />),
  ]
  return (
    <li className="space-y-2">
      <p className="text-sm font-medium [overflow-wrap:anywhere]">{why}</p>
      {cname}
      {cname && addresses.length > 0 && (
        <p className="text-xs text-muted-foreground">
          {name.split(".").length === 2 ? "Many DNS services don't allow a CNAME record for a domain itself." : "Your DNS service doesn't allow that?"} Then add{" "}
          {addresses.length > 1 ? "these" : "this"} instead:
        </p>
      )}
      {addresses}
      {!cname && !addresses.length && (
        <Callout tone="amber">
          The relay hasn't said yet where the domain should point. If this doesn't change, ask a System Admin to contact the relay's operator.
        </Callout>
      )}
      {observed ? <TargetFound {...props} observed={observed} /> : NOT_CHECKED}
      {observed?.caaWarning && <p className="text-xs [overflow-wrap:anywhere] text-amber-800 dark:text-amber-300">{observed.caaWarning}</p>}
    </li>
  )
}

function Records({ domain }: { domain: CustomDomain }) {
  const { dns, observed, observedWww, error, wwwError, checkedAt } = domain
  const needsCaa = [error, wwwError].includes("caa_forbidden") || !!observed?.caaWarning || !!observedWww?.caaWarning
  const parent = domain.domain.slice(domain.domain.indexOf(".") + 1)
  return (
    <section aria-label="DNS records" className="space-y-4">
      <p className="text-[0.8125rem] text-muted-foreground">
        Add these records where you manage the DNS of {domain.unicodeDomain}. Some DNS services want only the part of the name in front of your domain. If yours
        can route traffic through a proxy of its own, as Cloudflare does, turn that off for these records.
      </p>
      <ol className="list-decimal space-y-5 pl-5 marker:text-sm marker:font-medium">
        <li className="space-y-2">
          <p className="text-sm font-medium">Show that the domain is yours</p>
          <RecordCard type="TXT" name={dns.txt.name} value={dns.txt.value} />
          {!observed ? (
            NOT_CHECKED
          ) : observed.txtMatched ? (
            <Found isRight>Found in DNS. Keep this record for as long as you use the domain.</Found>
          ) : (
            <Found isRight={false}>Not in DNS yet, or with another value.</Found>
          )}
        </li>
        <Target name={domain.domain} why="Point the domain at the relay" dns={dns} observed={observed} status={domain.status} error={error} />
        {domain.wwwRedirect && (
          <Target
            name={wwwAlias(domain.domain)}
            why={`Point ${wwwAlias(domain.unicodeDomain)} at the relay`}
            dns={dns}
            observed={observedWww}
            status={domain.wwwStatus}
            error={wwwError}
          />
        )}
        {needsCaa && dns.caaIdentities.length > 0 && (
          <li className="space-y-2">
            <p className="text-sm font-medium">Allow the relay's certificate authority</p>
            {observed?.cname && (
              <p className="text-xs [overflow-wrap:anywhere] text-muted-foreground">
                {domain.domain} has a CNAME record, and a name with one can't have a CAA record. Point it at the relay with A or AAAA records instead, then add
                this one.
                {parent.includes(".") &&
                  ` Or add it to ${parent}, if that domain is yours: it counts for all names under it, so keep the CAA records that are already there.`}
              </p>
            )}
            {dns.caaIdentities.map((identity) => (
              <RecordCard
                key={identity}
                type="CAA"
                name={domain.domain}
                value={`0 issue "${identity}${dns.acmeAccountUri ? `; accounturi=${dns.acmeAccountUri}` : ""}"`}
              />
            ))}
          </li>
        )}
      </ol>
      <p className="text-xs text-muted-foreground">
        {checkedAt ? `Last checked ${relTime(checkedAt)}. ` : ""}
        {isChecking(domain) && "The relay checks again by itself every few minutes, for up to 7 days. Changes in DNS can take an hour or longer to show up."}
      </p>
    </section>
  )
}

function DomainDetails({ site, domain, onChange, onClose }: { site: WebSite; domain: CustomDomain; onChange: () => void; onClose: () => void }) {
  const hosting = useDb().webHosting.relay
  const [busy, run] = useBusy()
  const [outcome, setOutcome] = React.useState<(Result & { done: string }) | null>(null)
  const title = React.useRef<HTMLHeadingElement>(null)
  const status = domainStatus(site, domain, hosting)
  const www = wwwStatus(domain, hosting)
  const canCheck = !!hosting?.isOn && ["pending_dns", "provisioning_tls", "active"].includes(domain.status)
  React.useLayoutEffect(() => title.current?.focus(), [])

  const act = (action: (id: string) => Promise<Result>, done: string) =>
    run(async () => {
      setOutcome(null)
      setOutcome({ done, ...(await action(site.id)) })
    })
  const remove = async () => {
    const ok = await confirm({
      title: `Remove ${domain.unicodeDomain}?`,
      description: "It stops leading to this app now. The app keeps its other address. You can delete the domain's DNS records afterwards.",
      confirmText: "Remove domain",
      destructive: true,
    })
    if (!ok) return
    onClose()
    toastResult(await removeSiteDomain(site.id), "Domain removed")
  }
  return (
    <>
      <DialogHeader className="border-b px-5 py-4">
        <DialogTitle ref={title} tabIndex={-1} className="pr-6 [overflow-wrap:anywhere] outline-none">
          {domain.unicodeDomain}
        </DialogTitle>
        <DialogDescription className="[overflow-wrap:anywhere]">
          Custom domain of {site.name}
          {domain.domain !== domain.unicodeDomain && (
            <>
              . In DNS it is written <Mono>{domain.domain}</Mono>
            </>
          )}
          .
        </DialogDescription>
      </DialogHeader>
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-4">
        <div role="status" className="space-y-3 text-[0.8125rem] [overflow-wrap:anywhere]">
          <div>
            <StatusPill {...status} />
            <p className="mt-1.5">{status.detail}</p>
            {domain.message && <p className="mt-1 text-muted-foreground">The relay says: {domain.message}</p>}
          </div>
          {www && (
            <div>
              <p className="flex flex-wrap items-center gap-1.5">
                <span className="font-medium">{wwwAlias(domain.unicodeDomain)}</span> <StatusPill {...www} />
              </p>
              <p className="mt-1">{www.detail}</p>
            </div>
          )}
        </div>
        {hosting?.isOn && <Records domain={domain} />}
      </div>
      <DialogFooter className="m-0 flex-row flex-wrap justify-end gap-2 border-t px-5 py-3">
        <p role="status" className={cn("basis-full text-right text-xs empty:hidden", outcome && !outcome.ok ? "text-destructive" : "text-muted-foreground")}>
          {outcome && (outcome.ok ? outcome.done : outcome.error)}
        </p>
        <Button variant="ghost" className="mr-auto text-destructive" onClick={() => void run(remove)}>
          <Trash2Icon /> Remove
        </Button>
        <Button variant="outline" onClick={onChange} disabled={!hosting?.isOn || site.visibility !== "public"}>
          Change
        </Button>
        {canTurnBackOn(site, domain) && hosting?.isOn ? (
          <Button
            key="resume"
            aria-busy={busy}
            disabled={domain.status === "paused_disabled" && !!hosting.noCustomDomains}
            onClick={() => void act(resumeSiteDomain, "Turned back on.")}
          >
            Turn back on
          </Button>
        ) : (
          <Button key="check" aria-busy={busy} disabled={!canCheck} onClick={() => void act(checkSiteDomain, "Checked.")}>
            {busy ? <Spinner decorative /> : <RotateCwIcon />} Check now
          </Button>
        )}
      </DialogFooter>
    </>
  )
}

export function CustomDomainPanel({ site, onClose }: { site: WebSite; onClose: () => void }) {
  const domain = site.relay?.customDomain
  const [isChanging, setChanging] = React.useState(!domain)
  if (domain && !isChanging) {
    return <DomainDetails site={site} domain={domain} onChange={() => setChanging(true)} onClose={onClose} />
  }
  const back = () => setChanging(false)
  return <DomainForm site={site} onSaved={back} onCancel={domain ? back : onClose} />
}
