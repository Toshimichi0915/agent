import { cn } from "cn"
import { ChevronRightIcon, ExternalLinkIcon, GlobeIcon, LockIcon, RefreshCwIcon, ZapIcon } from "lucide-react"
import * as React from "react"

import { Callout, Pill, RowButton, toastResult } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { useBusy } from "@/hooks/use-busy"
import { pauseSiteDomain, retryRelayCertificate } from "@/lib/actions"
import { fullTime, isPast, relTime } from "@/lib/format"
import { confirm } from "@/lib/store"
import type { ID, RelayCertificate, RelayPlan, WebVisibility } from "@/lib/types"

export const NewTab = ({ children, ...props }: React.ComponentProps<"a"> & { href: string }) => (
  <a target="_blank" rel="noopener noreferrer" {...props}>
    {children}
    <span className="sr-only"> (opens in a new tab)</span>
  </a>
)

type UpgradeProps = { url: string | null; label?: string }

export function UpgradeButton({ url, label = "Upgrade plan", ...props }: UpgradeProps & React.ComponentProps<typeof Button>) {
  if (!url) return null
  return (
    <Button asChild size="sm" variant="outline" {...props}>
      <NewTab href={url}>
        {label} <ExternalLinkIcon aria-hidden />
      </NewTab>
    </Button>
  )
}

export function UpgradeLink({ url, label = "Upgrade plan" }: UpgradeProps) {
  if (!url) return null
  return (
    <NewTab href={url} className="inline-flex items-center gap-1 font-medium text-sky-700 underline-offset-2 hover:underline dark:text-sky-400">
      {label} <ExternalLinkIcon className="size-3" aria-hidden />
    </NewTab>
  )
}

export function GraceCallout({ plan: { graceUntil, upgradeUrl } }: { plan: RelayPlan }) {
  if (!graceUntil) return null
  const isOver = isPast(graceUntil)
  return (
    <Callout
      tone="amber"
      title={`Relay billing grace period ${isOver ? "ended" : "ends"} ${relTime(graceUntil)}`}
      action={<UpgradeButton url={upgradeUrl} label="Update billing" />}
    >
      {isOver
        ? "The Relay can lower this server's limits at any time now, which pauses the newest published apps and custom domains. Update billing to keep them online."
        : `Your published apps and custom domains remain online during the grace period. Update billing before ${fullTime(graceUntil)}, or the Relay may lower this server's limits and pause the newest ones.`}
    </Callout>
  )
}

export async function pauseDomain(siteId: ID, domain: string, app: string) {
  const ok = await confirm({
    title: `Pause ${domain}?`,
    description: `Traffic to ${domain} stops and its custom domain slot is freed. “${app}” stays online at its default address. A Workspace Admin can activate the domain again later.`,
    confirmText: "Pause domain",
    destructive: true,
  })
  if (ok) toastResult(await pauseSiteDomain(siteId), `${domain} paused`)
}

type RetryProps = { certificate: RelayCertificate; heir: string } & Pick<React.ComponentProps<typeof Button>, "variant" | "size" | "className">

export function RetryCertificate({ certificate: { name, error, isOrdering }, variant = "outline", size = "xs", ...props }: RetryProps) {
  const [busy, run] = useBusy()
  if (!error || isOrdering) return null
  return (
    <RowButton
      variant={variant}
      size={size}
      aria-label={`Retry HTTPS for ${name}`}
      aria-busy={busy}
      onClick={() => void run(async () => void toastResult(await retryRelayCertificate(name), "hortus is trying again."))}
      {...props}
    >
      <RefreshCwIcon /> Retry HTTPS
    </RowButton>
  )
}

type DeliveryProps = { visibility: WebVisibility; isServedByRelay: boolean; isCached?: boolean }

export function DeliveryPill({ visibility, isServedByRelay, isCached }: DeliveryProps) {
  if (visibility === "private") {
    return (
      <Pill
        icon={<LockIcon aria-hidden />}
        title="End-to-end encrypted straight to your server. Only members of the app's workspace can open it; the Relay never sees the content."
      >
        Private · Encrypted
      </Pill>
    )
  }
  return isServedByRelay ? (
    <Pill
      tone="sky"
      icon={<ZapIcon aria-hidden />}
      title="Public app accelerated by the Relay edge (HTTP/3, Brotli/gzip compression, traffic limits, and edge caching). Anyone with the link can open it without signing in."
    >
      Public · Edge{isCached && " cached"}
    </Pill>
  ) : (
    <Pill
      tone="amber"
      icon={<GlobeIcon aria-hidden />}
      title="End-to-end encrypted straight to your server. Anyone with the link can open it without signing in."
    >
      Public · Encrypted
    </Pill>
  )
}

export function UsageBar({ label, active, limit }: { label: string; active: number; limit: number }) {
  const percent = limit ? Math.min(100, Math.round((active / limit) * 100)) : 0
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={percent}
      aria-valuetext={`${active} of ${limit}`}
      className="h-2 overflow-hidden rounded-full bg-muted"
    >
      <div
        className={cn("h-full rounded-full", percent >= 100 ? "bg-amber-500" : percent >= 80 ? "bg-sky-500" : "bg-brand")}
        style={{ width: `${percent}%` }}
      />
    </div>
  )
}

export function Disclosure({
  title,
  hint,
  quiet,
  className,
  children,
}: {
  title: string
  hint?: string
  quiet?: boolean
  className?: string
  children: React.ReactNode
}) {
  return (
    <Collapsible className={cn("group/disclosure overflow-hidden rounded-xl border bg-card", className)}>
      <CollapsibleTrigger
        className={cn(
          "flex w-full items-center px-4 text-left font-medium outline-none hover:bg-muted/40 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
          quiet ? "gap-1.5 py-2.5 text-xs text-muted-foreground hover:text-foreground" : "gap-2 py-3 text-sm",
        )}
      >
        <ChevronRightIcon
          className={cn("shrink-0 text-muted-foreground transition-transform group-data-[state=open]/disclosure:rotate-90", quiet ? "size-3.5" : "size-4")}
        />
        <span className="flex min-w-0 flex-1 flex-wrap items-baseline justify-between gap-x-2">
          {title}
          {hint && <span className="text-xs font-normal text-muted-foreground">{hint}</span>}
        </span>
      </CollapsibleTrigger>
      <CollapsibleContent className="border-t">{children}</CollapsibleContent>
    </Collapsible>
  )
}
