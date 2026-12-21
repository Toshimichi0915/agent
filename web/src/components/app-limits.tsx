import { ArrowLeftRightIcon } from "lucide-react"
import * as React from "react"
import { Link } from "react-router"

import { GraceCallout, UpgradeButton, UpgradeLink } from "@/components/relay"
import { Callout, Pill, RowButton, toastResult } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { useBusy } from "@/hooks/use-busy"
import { useDbUntilSent } from "@/hooks/use-db-until-sent"
import { resumeSiteDomain, setSiteEnabled } from "@/lib/actions"
import type { Result } from "@/lib/api"
import { plural } from "@/lib/format"
import { isSysAdmin } from "@/lib/perms"
import { appLimitReached, hasPlan, isFull, pausedApps, pausedDomains, planLabel, type LimitReached, type Swap } from "@/lib/relay"
import { useDb, useMe } from "@/lib/store"
import { toast } from "@/lib/toast"
import type { HostingRelay, ID, Snapshot, WebSite } from "@/lib/types"

export const limitText = ({ active, limit, plan }: LimitReached<unknown>) => `Published app limit reached (${active} of ${limit}${plan ? ` · ${plan}` : ""})`

export const whyNoSwap = (canStayOff: boolean) =>
  `Active slots are held by workspaces you don't administer. ${canStayOff ? "Save as turned off or ask" : "Ask"} a Workspace Admin or System Admin to turn one off.`

export const elsewhereText = (others: number) => `+${others} active ${others === 1 ? "app" : "apps"} in workspaces you don't administer.`

export function SwapChoices({ apps, value, onChange }: { apps: Swap[]; value: ID | undefined; onChange: (id: ID) => void }) {
  const id = React.useId()
  return (
    <RadioGroup value={value} onValueChange={onChange} className="gap-1.5" aria-label="App to turn off in exchange">
      {apps.map((app) => (
        <label
          key={app.id}
          htmlFor={`${id}-${app.id}`}
          className="flex cursor-pointer items-start gap-2.5 rounded-lg border bg-background/80 p-2.5 text-sm has-data-[state=checked]:border-foreground/40"
        >
          <RadioGroupItem id={`${id}-${app.id}`} value={app.id} className="mt-0.5" />
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
            <span className="font-medium text-foreground">{app.name}</span> <span className="text-xs text-muted-foreground">in {app.workspace}</span>
            <span className="block text-xs text-muted-foreground">
              <span className="font-mono">{app.host}</span>
              {app.pauses && (app.pauses === app.host ? " · custom domain will also pause" : ` · pauses ${app.pauses}`)}
            </span>
          </span>
        </label>
      ))}
    </RadioGroup>
  )
}

export function useSwap(db: Snapshot, isNeeded: boolean, siteId?: ID) {
  const limit = appLimitReached(db)
  const [selected, choose] = React.useState<ID>()
  if (!limit || !isNeeded) return null
  const mine = limit.mine.filter(({ id }) => id !== siteId)
  if (!selected && mine[0]) choose(mine[0].id)
  const chosen = mine.find(({ id }) => id === selected)?.id
  return { ...limit, mine, chosen, choose, isGone: !!selected && !chosen && mine.length > 0 }
}

export const Announced = ({ children }: { children: React.ReactNode }) => (
  <p role="status" className={children ? "text-xs text-amber-900 dark:text-amber-200" : "sr-only"}>
    {children}
  </p>
)

export const CHOICE_GONE = "The selected app isn't active anymore. Choose another one to turn off."

export function SwapPanel({ site: { id: siteId, name }, onDone }: { site: WebSite; onDone: () => void }) {
  const [db, send] = useDbUntilSent()
  const swap = useSwap(db, true, siteId)
  const [busy, run] = useBusy()
  const isOnAlready = db.webSites.some(({ id, enabled }) => id === siteId && enabled)
  const turnOn = () =>
    run(async () => {
      const done = swap ? `Swapped active app — ${name} is starting…` : "Turned on. It's starting…"
      if (toastResult(await send(setSiteEnabled(siteId, true, swap?.chosen)), done)) onDone()
    })
  const title = isOnAlready ? `${name} is already on` : swap ? `Published app limit reached (${swap.active} of ${swap.limit})` : `Turn on ${name}`
  return (
    <>
      <DialogHeader>
        <DialogTitle className="flex items-start gap-2 pr-6">
          <ArrowLeftRightIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
          {title}
        </DialogTitle>
        <DialogDescription className="[overflow-wrap:anywhere]">
          {isOnAlready ? (
            "No other app has to be turned off for it."
          ) : swap ? (
            <>
              Your Relay{swap.plan && ` (${swap.plan})`} allows {plural(swap.limit, "active published app")} at once. Swap with an active app below
              {swap.upgradeUrl && " or upgrade your Relay plan"} to turn on <strong>{name}</strong>.
            </>
          ) : (
            "There is space for another app now."
          )}
        </DialogDescription>
      </DialogHeader>
      <Announced>{isOnAlready ? `Someone else turned on ${name} in the meantime.` : swap?.isGone && CHOICE_GONE}</Announced>
      {isOnAlready ? (
        <DialogFooter>
          <Button onClick={onDone}>Done</Button>
        </DialogFooter>
      ) : (
        <>
          {swap && (
            <div className="space-y-3">
              {swap.mine.length > 0 ? (
                <>
                  <p className="text-sm font-medium">Turn off this app in exchange</p>
                  <SwapChoices apps={swap.mine} value={swap.chosen} onChange={swap.choose} />
                </>
              ) : (
                <Callout tone="amber" title="No active apps you can swap">
                  {whyNoSwap(false)}
                </Callout>
              )}
              {swap.others > 0 && <p className="text-xs text-muted-foreground">{elsewhereText(swap.others)}</p>}
            </div>
          )}
          <DialogFooter className="flex-wrap gap-2">
            <UpgradeButton url={swap?.upgradeUrl ?? null} size="default" className="sm:mr-auto" />
            <Button variant="ghost" onClick={onDone}>
              Cancel
            </Button>
            <Button aria-busy={busy} disabled={!!swap && !swap.chosen} onClick={() => void turnOn()}>
              {swap ? (
                <>
                  <ArrowLeftRightIcon /> Swap &amp; turn on
                </>
              ) : (
                "Turn on"
              )}
            </Button>
          </DialogFooter>
        </>
      )}
    </>
  )
}

async function inTurn(ids: ID[], act: (id: ID) => Promise<Result>, done: (count: number) => string) {
  let count = 0
  for (const id of ids) {
    if (!toastResult(await act(id))) break
    count++
  }
  if (count) toast.success(done(count))
}

function RelayCallouts({ sites, relay, heir }: { sites: WebSite[]; relay: HostingRelay; heir: string }) {
  const [busy, run] = useBusy()
  const apps = pausedApps(sites, relay)
  const domains = pausedDomains(sites, relay)
  const isPlan = hasPlan(relay.plan)
  const whose = isPlan ? "Your Relay plan" : "This Relay"
  const button = (label: string, turnOn: () => Promise<void>) => (
    <RowButton size="sm" aria-busy={busy} heir={heir} onClick={() => void run(turnOn)}>
      {label}
    </RowButton>
  )
  return (
    <>
      {apps.length > 0 && (
        <Callout
          tone="sky"
          title={`${plural(apps.length, "paused app")} can be turned back on`}
          action={button(`Re-enable paused ${apps.length === 1 ? "app" : "apps"}`, () =>
            inTurn(
              apps.map(({ id }) => id),
              (id) => setSiteEnabled(id, true),
              (count) => `Turned on ${plural(count, "app")}`,
            ),
          )}
        >
          {whose} now has space for apps previously paused by {isPlan ? "the plan limit" : "its limit"} ({apps.map(({ name }) => name).join(", ")}). hortus
          never turns paused apps back on automatically.
        </Callout>
      )}
      {domains.length > 0 && (
        <Callout
          tone="sky"
          title={`${plural(domains.length, "paused custom domain")} can be re-activated`}
          action={button(`Re-activate custom ${domains.length === 1 ? "domain" : "domains"}`, () =>
            inTurn(
              domains.map(({ id }) => id),
              resumeSiteDomain,
              (count) => `Re-activated ${plural(count, "custom domain")}`,
            ),
          )}
        >
          {whose} now has custom domain slots available ({domains.map(({ relay }) => relay!.customDomain!.unicodeDomain).join(", ")}). Re-activate them to
          resume DNS and HTTPS verification.
        </Callout>
      )}
    </>
  )
}

export function RelayLimits({ sites, canChange }: { sites: WebSite[]; canChange: boolean }) {
  const { relay } = useDb().webHosting
  const me = useMe()
  const id = React.useId()
  if (!relay?.isOn) return null
  const { usage, plan } = relay
  const areAppsFull = isFull(usage.apps)
  const areDomainsFull = plan.customDomains && isFull(usage.customDomains)
  const hasDomains = relay.servesPublicApps && relay.servesCustomDomains
  const canUpgrade = plan.upgradeUrl && (areAppsFull || (hasDomains && (!plan.customDomains || areDomainsFull)))
  return (
    <div className="mb-3 space-y-2.5">
      <div
        id={id}
        role="group"
        aria-label="Relay limits"
        className="flex flex-wrap items-center justify-between gap-2 rounded-xl border bg-muted/25 px-3.5 py-2 text-xs outline-none"
      >
        <div className="flex flex-wrap items-center gap-2">
          <Pill tone={areAppsFull ? "amber" : "neutral"}>
            Published apps: {usage.apps.active} / {usage.apps.limit}
          </Pill>
          {hasDomains && (
            <Pill tone={areDomainsFull ? "amber" : "neutral"}>
              Custom domains:{" "}
              {plan.customDomains ? `${usage.customDomains.active} / ${usage.customDomains.limit}` : plan.name === "free" ? "0 / 0 (Free)" : "Unavailable"}
            </Pill>
          )}
          <span className="text-muted-foreground">{planLabel(plan)}</span>
        </div>
        <div className="flex items-center gap-2 empty:hidden">
          {canUpgrade && <UpgradeLink url={plan.upgradeUrl} />}
          {isSysAdmin(me) && (
            <Link to="/settings/admin/relay" className="text-muted-foreground underline-offset-2 hover:text-foreground hover:underline">
              Relay settings
            </Link>
          )}
        </div>
      </div>
      <GraceCallout plan={plan} />
      {canChange && <RelayCallouts sites={sites} relay={relay} heir={id} />}
    </div>
  )
}
