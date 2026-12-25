import { CheckCircle2Icon, CloudIcon, ExternalLinkIcon } from "lucide-react"
import * as React from "react"

import { wwwAlias } from "@shared/domains"
import { domainErrorText, wwwErrorText } from "@shared/wording"
import { DnsRecordHeader, DnsRecordRow } from "@/components/dns-records"
import { FieldBlock } from "@/components/editors"
import { Callout, CopyButton, Mono, SecretInput, StatusPill } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Spinner } from "@/components/ui/spinner"
import { useBusy } from "@/hooks/use-busy"
import { applyCloudflare, previewCloudflare } from "@/lib/actions"
import type { Failure } from "@/lib/api"
import { plural } from "@/lib/format"
import { domainStatus, wwwStatus } from "@/lib/relay"
import { useDb } from "@/lib/store"
import type { CloudflareApplied, CloudflarePlan, CloudflareRecord, CustomDomain, WebSite } from "@/lib/types"
import { likelyZone } from "@/lib/web"

const PERMISSIONS = JSON.stringify([
  { key: "zone", type: "read" },
  { key: "dns", type: "edit" },
])
const TOKEN_URL = `https://dash.cloudflare.com/profile/api-tokens?${new URLSearchParams({ permissionGroupKeys: PERMISSIONS, accountId: "*", zoneId: "all", name: "hortus-dns-setup" })}`

const asText = (records: CloudflareRecord[]) =>
  records.map(({ name, type, content, proxied }) => [name, type, content, proxied ? "Proxied" : "DNS only"].join("\t")).join("\n")
const without = (records: CloudflareRecord[], others: CloudflareRecord[]) => records.filter((one) => !others.some((other) => asText([one]) === asText([other])))
const isUnknown = ({ code }: Failure) => !code || code === "internal" || code === "cloudflare_outcome_unknown"

function Records({ title, records, action }: { title: string; records: CloudflareRecord[]; action?: React.ReactNode }) {
  const id = React.useId()
  if (!records.length) return null
  return (
    <section aria-labelledby={id} className="space-y-1.5">
      <div className="flex min-h-7 items-center justify-between gap-2">
        <h3 id={id} className="text-sm font-medium">
          {title}
        </h3>
        {action}
      </div>
      <div className="overflow-hidden rounded-xl border bg-card">
        <DnsRecordHeader />
        <ul aria-labelledby={id} className="divide-y">
          {records.map((record) => (
            <DnsRecordRow
              key={asText([record])}
              type={record.type}
              name={record.name}
              value={record.content}
              note={record.proxied ? "Proxied through Cloudflare (orange cloud)" : undefined}
            />
          ))}
        </ul>
      </div>
    </section>
  )
}

function DeletedRecords({ records, title = `Deleted ${plural(records.length, "record")}` }: { records: CloudflareRecord[]; title?: string }) {
  if (!records.length) return null
  return (
    <div className="space-y-1.5">
      <Records
        title={title}
        records={records}
        action={
          <span className="flex items-center gap-1 text-xs text-muted-foreground">
            Copy all <CopyButton text={asText(records)} label="Copy all of these records" className="size-7" />
          </span>
        }
      />
      <p className="text-xs text-muted-foreground">
        Copy these now if you might need to restore them in Cloudflare. They aren't shown again after you close this window.
      </p>
    </div>
  )
}

const TITLES: Record<string, string> = {
  cloudflare_global_key: "Use an API token",
  invalid: "Check the token",
  cloudflare_no_zone: "Domain not found with this token",
  cloudflare_no_target: "The Relay can't be used for this setup yet",
  cloudflare_error: "Cloudflare returned an error",
  cloudflare_unreachable: "Couldn't read from Cloudflare",
  cloudflare_plan_changed: "Records changed in Cloudflare",
}

type Problem = { failure: Failure; isUnknown: boolean }

function ProblemCallout({
  problem: { failure, isUnknown },
  zone,
  wasUnknown,
  onManual,
}: {
  problem: Problem
  zone: string
  wasUnknown: boolean
  onManual: () => void
}) {
  const ref = React.useRef<HTMLDivElement>(null)
  React.useEffect(() => ref.current?.focus(), [failure])
  const isChanged = failure.code === "cloudflare_plan_changed"
  const title = isUnknown ? "The result is unknown" : (TITLES[failure.code ?? ""] ?? "Setup can't run right now")
  return (
    <div ref={ref} role="alert" tabIndex={-1} className="outline-none">
      <Callout tone={isUnknown || isChanged ? "amber" : "rose"} title={title}>
        {isUnknown ? (
          <p>hortus got no confirmation, so the changes may or may not have been saved. Check the current records to see.</p>
        ) : isChanged ? (
          <p>
            {wasUnknown
              ? "These records changed after you reviewed them, possibly because your earlier attempt was saved late. This attempt changed nothing."
              : "These records changed after you reviewed them, so hortus didn't change anything."}{" "}
            Review the updated list below.
          </p>
        ) : (
          <>
            <p>{failure.error}</p>
            {failure.code === "cloudflare_no_zone" && (
              <ul className="mt-1 list-disc space-y-0.5 pl-4">
                <li>The token may be missing the Zone: Read permission.</li>
                <li>The token may be limited to a domain other than {zone}.</li>
                <li>{zone} may not be active on Cloudflare yet.</li>
              </ul>
            )}
            <p className="mt-1">
              {wasUnknown ? "This attempt changed nothing, but the changes you approved earlier may have been saved." : "No DNS records were changed."}{" "}
              <button type="button" className="font-medium underline underline-offset-2" onClick={onManual}>
                Add the records yourself instead
              </button>
            </p>
          </>
        )}
      </Callout>
    </div>
  )
}

function TokenStep({
  id,
  zone,
  token,
  onToken,
  onSubmit,
}: {
  id: string
  zone: string
  token: string
  onToken: (token: string) => void
  onSubmit: () => void
}) {
  return (
    <form
      id={id}
      className="space-y-5"
      onSubmit={(e) => {
        e.preventDefault()
        if (token.trim()) onSubmit()
      }}
    >
      <div className="space-y-2">
        <h3 className="text-sm font-medium">1. Create an API token</h3>
        <p className="text-xs text-muted-foreground">Cloudflare opens with the right permissions already selected. Before you create the token:</p>
        <ul className="list-disc space-y-1 pl-4 text-xs text-muted-foreground">
          <li>
            Under Zone Resources, choose only <Mono>{zone}</Mono>.
          </li>
          <li>Under TTL, set an end date soon, such as tomorrow.</li>
        </ul>
        <Button asChild size="sm" variant="outline">
          <a href={TOKEN_URL} target="_blank" rel="noopener noreferrer">
            Create token in Cloudflare <ExternalLinkIcon />
          </a>
        </Button>
      </div>
      <FieldBlock
        label="2. Paste the token"
        htmlFor={`${id}-token`}
        hint="Used only for this setup and never saved. It needs Zone: Read and DNS: Edit. A Global API Key won't work."
      >
        <SecretInput id={`${id}-token`} value={token} onChange={onToken} placeholder="Cloudflare API token" />
      </FieldBlock>
    </form>
  )
}

function Warnings({ domain, plan }: { domain: CustomDomain; plan: CloudflarePlan }) {
  const { baseDomain } = useDb().webHosting
  const isTraffic = ({ name }: CloudflareRecord) => name !== domain.dns.txt.name
  const hidesWildcard = domain.domain === baseDomain && plan.zoneName !== baseDomain && plan.create.length > 0
  return (
    <>
      {plan.remove.some(isTraffic) && (
        <Callout tone="amber" title="This can take a current website offline">
          <ul className="list-disc space-y-0.5 pl-4">
            <li>Any site served through the deleted records stops working at these names.</li>
            <li>
              Other names that point to them are affected too, such as email whose MX record targets {domain.domain}
              {!domain.wwwRedirect && `, or a ${wwwAlias(domain.domain)} CNAME`}.
            </li>
            <li>HTTPS starts only after the Relay gets a certificate, usually within a few minutes.</li>
          </ul>
        </Callout>
      )}
      {hidesWildcard && (
        <Callout tone="amber" title="Check the wildcard record of your other apps">
          If the other apps have no <Mono>*.{baseDomain}</Mono> record and rely on the wildcard of a domain above it, add one first. The new records stop that
          wildcard from working for them.
        </Callout>
      )}
    </>
  )
}

function Outcome({ site, domain, applied }: { site: WebSite; domain: CustomDomain; applied: CloudflareApplied }) {
  const { relay } = useDb().webHosting
  const { plan, checkProblem } = applied
  const now = site.relay?.customDomain?.domain === domain.domain ? site.relay.customDomain : domain
  const isLive = !checkProblem && now.status === "active" && !now.error
  const www = wwwStatus(now, relay)
  const lastCheck =
    checkProblem ??
    (now.error === "dns_txt_missing"
      ? "The new verification record isn't visible yet."
      : now.error === "dns_target_mismatch"
        ? "The domain doesn't point to the Relay yet."
        : now.error === "dns_mixed_ips"
          ? "The domain still returns some old IP addresses."
          : now.error && domainErrorText(now.error))
  return (
    <>
      {isLive ? (
        <Callout tone="emerald" icon={<CheckCircle2Icon />} title={`${now.unicodeDomain} is live with HTTPS`}>
          The DNS records are in place and verified.
        </Callout>
      ) : (
        <Callout tone="sky" title="The records are in place. DNS may take a few minutes to update">
          <p>You can close this window. The Relay keeps checking and turns on HTTPS automatically.</p>
          <p className="mt-1.5 flex flex-wrap items-center gap-1.5">
            Status: <StatusPill {...domainStatus(now, relay)} />
          </p>
          {lastCheck && <p className="mt-1">Last check: {lastCheck}</p>}
        </Callout>
      )}
      {www && now.wwwStatus !== "active" && (
        <Callout tone={isLive ? "amber" : "sky"} title={`${wwwAlias(now.unicodeDomain)} isn't redirecting yet`}>
          <p className="flex flex-wrap items-center gap-1.5">
            Status: <StatusPill {...www} />
          </p>
          <p className="mt-1">
            {!isLive
              ? "The Relay checks this after the main domain is verified."
              : now.wwwError
                ? wwwErrorText(now.wwwError)
                : "The Relay checks it separately. This doesn't affect the main domain."}
          </p>
        </Callout>
      )}
      <Records title={`Added ${plural(plan.create.length, "record")}`} records={plan.create} />
    </>
  )
}

function applyLabel({ remove, create }: CloudflarePlan): string {
  if (remove.length && create.length) return `Delete ${remove.length} and add ${create.length}`
  if (remove.length) return `Delete ${plural(remove.length, "record")}`
  return create.length ? `Add ${plural(create.length, "record")}` : "Check DNS now"
}

export function CloudflareSetup({ site, domain, onClose }: { site: WebSite; domain: CustomDomain; onClose: () => void }) {
  const formId = React.useId()
  const title = React.useRef<HTMLHeadingElement>(null)
  const [token, setToken] = React.useState("")
  const [plan, setPlan] = React.useState<CloudflarePlan | null>(null)
  const [problem, setProblem] = React.useState<Problem | null>(null)
  const [applied, setApplied] = React.useState<CloudflareApplied | null>(null)
  const [unconfirmed, setUnconfirmed] = React.useState<CloudflareRecord[]>([])
  const [wasUnknown, setWasUnknown] = React.useState(false)
  const [isReading, read] = useBusy()
  const [isApplying, write] = useBusy()

  const isEmpty = !!plan && !plan.remove.length && !plan.create.length
  const zone = plan?.zoneName ?? likelyZone(domain.domain)
  const deletedEarlier = plan && !problem?.isUnknown ? without(unconfirmed, [...plan.remove, ...plan.keep]) : []
  const deleted = applied ? [...deletedEarlier, ...applied.plan.remove] : deletedEarlier
  const mustRead = isApplying || unconfirmed.length > 0 || deleted.length > 0

  const shown = React.useRef({ plan, applied })
  React.useEffect(() => {
    if (shown.current.plan === plan && shown.current.applied === applied) return
    shown.current = { plan, applied }
    if (!problem) title.current?.focus()
  }, [plan, applied, problem])

  const preview = () =>
    read(async () => {
      const result = await previewCloudflare(site.id, token)
      setPlan(result.ok ? result.value : null)
      setProblem(result.ok ? null : { failure: result, isUnknown: false })
    })
  const apply = (reviewed: CloudflarePlan) =>
    write(async () => {
      const result = await applyCloudflare(site.id, token, reviewed.hash)
      if (result.ok) {
        setToken("")
        setProblem(null)
        setApplied(result.value)
        return
      }
      const unknown = isUnknown(result)
      if (unknown) {
        setWasUnknown(true)
        setUnconfirmed((before) => [...before, ...without(reviewed.remove, before)])
      }
      setProblem({ failure: result, isUnknown: unknown })
      if (result.code === "cloudflare_plan_changed") setPlan((result.details as { plan: CloudflarePlan }).plan)
    })
  const close = () => {
    if (!isApplying) onClose()
  }
  const keepOpen = (e: Event) => mustRead && e.preventDefault()

  const name = <strong className="font-medium text-foreground">{domain.domain}</strong>
  const usesAddresses = !!applied && [...applied.plan.keep, ...applied.plan.create].some(({ type }) => type === "A" || type === "AAAA")
  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent
        className="flex max-h-[92svh] flex-col gap-0 p-0 sm:max-w-2xl"
        showCloseButton={!isApplying}
        onInteractOutside={(e) => e.preventDefault()}
        onEscapeKeyDown={keepOpen}
      >
        <DialogHeader className="border-b px-5 py-4">
          <DialogTitle ref={title} tabIndex={-1} className="flex items-center gap-2 outline-none">
            <CloudIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            {applied ? "DNS setup finished" : !plan ? "Set up with Cloudflare" : isEmpty ? "Records are already correct" : "Review DNS changes"}
          </DialogTitle>
          <DialogDescription>
            {applied ? (
              <>Results for {name}.</>
            ) : !plan ? (
              <>hortus adds the DNS records for {name} in your Cloudflare account. Nothing changes until you approve it.</>
            ) : isEmpty ? (
              <>Everything {name} needs is already in Cloudflare. You can check DNS now.</>
            ) : (
              <>
                These records will change in <strong className="font-medium text-foreground">{zone}</strong> on Cloudflare. All changes are saved together, or
                none are.
              </>
            )}
          </DialogDescription>
          <p role="status" className="sr-only">
            {isReading && "Reading records from Cloudflare…"}
            {isApplying && (isEmpty ? "Checking DNS…" : "Saving to Cloudflare…")}
          </p>
        </DialogHeader>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4">
          {problem && <ProblemCallout problem={problem} zone={zone} wasUnknown={wasUnknown} onManual={onClose} />}
          {applied ? (
            <>
              <Outcome site={site} domain={domain} applied={applied} />
              <DeletedRecords records={deleted} />
              <div className="space-y-1 text-xs text-muted-foreground">
                <p>hortus didn't save your token. You can delete it in Cloudflare now.</p>
                {usesAddresses && <p>Some records use the Relay's IP addresses. If those addresses change, run this setup again.</p>}
              </div>
            </>
          ) : plan ? (
            <>
              {!problem?.isUnknown && <Warnings domain={domain} plan={plan} />}
              <DeletedRecords records={deleted} />
              <Records title={`Delete ${plural(plan.remove.length, "record")}`} records={plan.remove} />
              <Records title={`Add ${plural(plan.create.length, "record")}`} records={plan.create} />
              <Records title={`Keep ${plural(plan.keep.length, "record")}`} records={plan.keep} />
              {!isEmpty && <p className="text-xs text-muted-foreground">No other records in {zone} are changed, including email (MX) records.</p>}
            </>
          ) : (
            <>
              <DeletedRecords records={unconfirmed} title={`${plural(unconfirmed.length, "record")} that may have been deleted`} />
              <TokenStep id={formId} zone={zone} token={token} onToken={setToken} onSubmit={() => void preview()} />
            </>
          )}
        </div>

        <DialogFooter className="m-0 border-t px-5 py-3">
          {applied ? (
            <Button type="button" onClick={onClose}>
              Done
            </Button>
          ) : plan ? (
            <>
              <Button
                type="button"
                variant="ghost"
                disabled={isApplying || isReading}
                onClick={() => {
                  setPlan(null)
                  setProblem(null)
                }}
              >
                Back
              </Button>
              {problem?.isUnknown ? (
                <Button type="button" aria-busy={isReading} onClick={() => void preview()}>
                  {isReading && <Spinner decorative className="size-3.5" />} Check current records
                </Button>
              ) : (
                <Button type="button" variant={plan.remove.length ? "destructive" : "default"} aria-busy={isApplying} onClick={() => void apply(plan)}>
                  {isApplying && <Spinner decorative className="size-3.5" />}
                  {isApplying ? (isEmpty ? "Checking DNS…" : "Saving to Cloudflare…") : applyLabel(plan)}
                </Button>
              )}
            </>
          ) : (
            <>
              <Button type="button" variant="ghost" onClick={onClose}>
                Cancel
              </Button>
              <Button type="submit" form={formId} disabled={!token.trim()} aria-busy={isReading}>
                {isReading && <Spinner decorative className="size-3.5" />} {isReading ? "Reading records…" : "Review changes"}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
