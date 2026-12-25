import { cn } from "cn"
import {
  ExternalLinkIcon,
  GlobeIcon,
  Link2Icon,
  LockIcon,
  PencilIcon,
  PlusIcon,
  PowerIcon,
  RotateCwIcon,
  ScrollTextIcon,
  ServerIcon,
  ShieldCheckIcon,
  ShieldOffIcon,
  Trash2Icon,
  ZapIcon,
} from "lucide-react"
import * as React from "react"
import { Link } from "react-router"

import { wwwAlias } from "@shared/domains"
import { MAX_LOG_LINES } from "@shared/web"
import { ownerRestoredText, siteRejectionText, webErrorText } from "@shared/wording"
import { Announced, CHOICE_GONE, elsewhereText, limitText, RelayLimits, SwapChoices, SwapPanel, useSwap, whyNoSwap } from "@/components/app-limits"
import { CustomDomainPanel } from "@/components/custom-domain"
import { DialogForm, FieldBlock, FormDialog, RadioCards, useEdit } from "@/components/editors"
import { DeliveryPill, NewTab, RetryCertificate, UpgradeButton } from "@/components/relay"
import { Affixed, LogPanel, SandboxButtons, useStateChanges } from "@/components/sandbox"
import { ResourceChecklist } from "@/components/sessions"
import { Callout, CopyButton, EmptyState, Pill, RowButton, RowMenu, toastResult, UnavailableMenuItem, type Tone } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { useBusy } from "@/hooks/use-busy"
import { useDbUntilSent } from "@/hooks/use-db-until-sent"
import { deleteSite, purgeSiteCache, restartSite, saveSite, setSiteEnabled, webSandbox } from "@/lib/actions"
import { plural, relTime } from "@/lib/format"
import { envCredentials, isMember, isSysAdmin, isWorkspaceAdmin, ownerLabel, restoredOwner, unavailableAccess } from "@/lib/perms"
import {
  addressStatus,
  appLimitReached,
  CACHE_MODE,
  domainStatus,
  isAtEdge,
  isDomainOn,
  needsVerification,
  wwwStatus,
  type PillStatus,
  type Status,
} from "@/lib/relay"
import { confirm, useDb, useMe } from "@/lib/store"
import { toast, withPending } from "@/lib/toast"
import type { CustomDomain, HostingRelay, ID, Snapshot, WebSandbox, WebSite, WebSiteSpec, Workspace } from "@/lib/types"
import {
  canRestartSite,
  emptySpec,
  freePort,
  hasProblems,
  hostingOn,
  shortUrl,
  SITE_STATE_LABEL,
  sitesOf,
  siteState,
  specOf,
  specProblems,
  webSandboxOf,
  type SiteState,
} from "@/lib/web"

const STATE_TONE: Record<SiteState, Tone> = {
  off: "neutral",
  hosting_off: "neutral",
  stopped: "amber",
  starting: "sky",
  running: "emerald",
  restarting: "sky",
  crash_loop: "rose",
}

export function SiteStatePill({ state }: { state: SiteState }) {
  return (
    <Pill tone={STATE_TONE[state]} icon={state === "starting" || state === "restarting" ? <Spinner decorative className="size-3" /> : undefined}>
      {SITE_STATE_LABEL[state]}
    </Pill>
  )
}

function VisibilityPill({ visibility, cacheMode }: Pick<WebSite, "visibility" | "cacheMode">) {
  const { relay } = useDb().webHosting
  if (!relay?.isOn) {
    return visibility === "public" ? (
      <Pill tone="amber" icon={<GlobeIcon aria-hidden />} title="Anyone with the link can open it, without signing in.">
        Public
      </Pill>
    ) : (
      <Pill icon={<LockIcon aria-hidden />} title="Only members of this workspace can open it, after signing in to hortus.">
        Members only
      </Pill>
    )
  }
  return <DeliveryPill visibility={visibility} isServedByRelay={relay.servesPublicApps} isCached={cacheMode !== "bypass"} />
}

const statusIcon = ({ tone, busy }: PillStatus) =>
  busy ? <Spinner decorative className="size-3" /> : tone === "emerald" ? <ShieldCheckIcon aria-hidden /> : <ShieldOffIcon aria-hidden />

function HttpsPill({ site, status }: { site: WebSite; status: Status }) {
  const certificate = site.relay!.edge ? null : site.relay!.certificate
  const db = useDb()
  const canRetry = isSysAdmin(db.me) && db.webHosting.relay!.isConnected
  const id = React.useId()
  return (
    <span id={id} className="inline-flex items-center gap-1 rounded-md outline-none">
      <Pill tone={status.tone} icon={statusIcon(status)} title={status.detail}>
        {status.label}
      </Pill>
      {certificate && canRetry && <RetryCertificate certificate={certificate} heir={id} className="h-5 px-1.5 text-[0.6875rem] [&_svg]:size-3!" />}
    </span>
  )
}

const VISIBILITY = [
  ["private", "Workspace members", "People in this workspace, after signing in to hortus."],
  ["public", "Anyone with the link", "No sign-in. Search engines and strangers can reach it."],
] as const

const CACHE_MODES = (["static_assets", "respect_origin", "bypass"] as const).map(
  (mode) => [mode, CACHE_MODE[mode].label, CACHE_MODE[mode].description] as const,
)

function DomainWillPause({ domain: { unicodeDomain, status } }: { domain: CustomDomain }) {
  const name = <span className="font-mono">{unicodeDomain}</span>
  return isDomainOn(status) ? (
    <Callout tone="amber" title={`Custom domain ${unicodeDomain} will pause`}>
      Private apps stay end-to-end encrypted on your default address only. Switching to Private pauses {name} and clears its edge certificate immediately. It
      comes back when you make the app public again.
    </Callout>
  ) : (
    <Callout tone="amber" title={`Custom domain ${unicodeDomain} stays paused while Private`}>
      Private apps stay end-to-end encrypted on your default address only. {name} will remain saved as paused while the app is Private.
    </Callout>
  )
}

export function SiteFields({
  db,
  w,
  value,
  onChange,
  siteId,
  idPrefix,
  disabled,
  offered,
  showMissing,
}: {
  db: Snapshot
  w: Workspace
  value: WebSiteSpec
  onChange: (v: WebSiteSpec) => void
  siteId?: ID
  idPrefix: string
  disabled?: boolean
  offered?: ID[]
  showMissing?: boolean
}) {
  const { relay } = db.webHosting
  const current = db.webSites.find((s) => s.id === siteId)
  const domain = current?.relay?.customDomain
  const set = (patch: Partial<WebSiteSpec>) => onChange({ ...value, ...patch })
  const problems = specProblems(db, w, value, siteId)
  const usable = envCredentials(db, w).filter((c) => !offered || offered.includes(c.id))
  const missing = unavailableAccess(db, w, value.credentialIds, [])
  const base = db.webHosting.baseDomain ?? "your app domain"
  return (
    <>
      <FieldBlock
        label="Name"
        htmlFor={`${idPrefix}-name`}
        hint="Letters, digits, - and _. Shown in lists, and the agent uses it to refer to the app."
        error={showMissing || value.name.trim() ? problems.name : null}
      >
        <Input
          id={`${idPrefix}-name`}
          value={value.name}
          onChange={(e) => set({ name: e.target.value })}
          placeholder="dashboard"
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
        />
      </FieldBlock>
      <FieldBlock
        label="Start command"
        htmlFor={`${idPrefix}-command`}
        hint="Runs in the folder below and keeps running. The app must listen on the port below, which is also in the PORT environment variable."
        error={showMissing || value.command.trim() ? problems.command : null}
      >
        <Textarea
          id={`${idPrefix}-command`}
          value={value.command}
          onChange={(e) => set({ command: e.target.value })}
          rows={2}
          className="font-mono text-[0.8125rem]"
          placeholder="npm start"
          spellCheck={false}
          disabled={disabled}
        />
      </FieldBlock>
      <div className="grid gap-5 sm:grid-cols-[1fr_9rem]">
        <FieldBlock
          label="Folder"
          htmlFor={`${idPrefix}-cwd`}
          hint="For example web or apps/dashboard. Leave empty for the top of the workspace."
          error={problems.cwd}
        >
          <Affixed
            id={`${idPrefix}-cwd`}
            before="/workspace/"
            value={value.cwd === "." ? "" : value.cwd}
            onChange={(e) => set({ cwd: e.target.value || "." })}
            placeholder="(top folder)"
            spellCheck={false}
            autoComplete="off"
            disabled={disabled}
          />
        </FieldBlock>
        <FieldBlock label="Port" htmlFor={`${idPrefix}-port`} error={problems.port}>
          <Input
            id={`${idPrefix}-port`}
            type="number"
            inputMode="numeric"
            min={1024}
            max={65535}
            value={Number.isFinite(value.port) ? String(value.port) : ""}
            onChange={(e) => set({ port: e.target.value === "" ? NaN : Number(e.target.value) })}
            disabled={disabled}
          />
        </FieldBlock>
      </div>
      <FieldBlock
        label="Address"
        htmlFor={`${idPrefix}-subdomain`}
        hint={siteId ? "Changing it breaks links people already have." : "Leave empty to make one from the name."}
        error={problems.subdomain}
      >
        <Affixed
          id={`${idPrefix}-subdomain`}
          after={`.${base}`}
          value={value.subdomain}
          onChange={(e) => set({ subdomain: e.target.value.toLowerCase() })}
          placeholder={current?.subdomain ?? "automatic"}
          spellCheck={false}
          autoComplete="off"
          disabled={disabled}
        />
      </FieldBlock>
      <FieldBlock label="Who can open it">
        <RadioCards
          idPrefix={`${idPrefix}-visibility`}
          value={value.visibility}
          onChange={(visibility) => set({ visibility })}
          options={VISIBILITY}
          className="grid gap-2 sm:grid-cols-2"
          disabled={disabled}
        />
      </FieldBlock>
      {value.visibility === "private" && current?.visibility === "public" && domain && <DomainWillPause domain={domain} />}
      {needsVerification(value, relay) && (
        <Callout
          tone="rose"
          title="Relay account verification required for public apps"
          action={
            !disabled && (
              <Button type="button" size="sm" variant="outline" onClick={() => set({ visibility: "private" })}>
                Switch to Private
              </Button>
            )
          }
        >
          Your Relay currently blocks publishing public apps until your account is verified. Switch to Workspace members (Private) or verify your Relay account
          first.
        </Callout>
      )}
      {value.visibility === "public" && (
        <Callout tone="amber" title="Public apps are on the open internet">
          hortus limits how fast visitors can send requests, but mistakes in the app itself, such as a missing login or serving files it shouldn't, are open to
          everyone. Don't give a public app credentials it doesn't need, and keep sensitive work in a separate workspace.
          {isAtEdge(value, relay) && " Your Relay serves public apps itself, so its operator can read and change what visitors and the app send each other."}
        </Callout>
      )}
      {isAtEdge(value, relay) && (
        <FieldBlock
          label="Edge caching"
          hint="Controls how your Relay caches public responses. Responses with cookies or private headers are never shared across visitors."
        >
          <RadioCards
            idPrefix={`${idPrefix}-cache`}
            value={value.cacheMode ?? "static_assets"}
            onChange={(cacheMode) => set({ cacheMode })}
            options={CACHE_MODES}
            className="space-y-2"
            disabled={disabled}
          />
        </FieldBlock>
      )}
      <div className="space-y-1.5">
        <p className="text-sm font-medium">Credentials (optional)</p>
        <p className="text-xs text-muted-foreground">
          Their values become environment variables for this app only.{" "}
          {offered ? "Only the credentials the agent asked for can be used here." : "Only API key credentials turned on for this workspace can be used."}
        </p>
        <ResourceChecklist
          credentials={usable}
          connectors={[]}
          credentialIds={value.credentialIds}
          mcpServerIds={[]}
          onChange={(credentialIds) => set({ credentialIds })}
          disabled={disabled}
          empty={offered ? "The agent didn't ask for any credentials." : "No API key credentials are turned on for this workspace."}
        />
        {missing.length > 0 && (
          <Callout
            tone="rose"
            title={`${plural(missing.length, "credential")} no longer available`}
            action={
              !disabled && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  onClick={() => set({ credentialIds: value.credentialIds.filter((id) => !missing.some((m) => m.id === id)) })}
                >
                  Remove
                </Button>
              )
            }
          >
            {missing.map((m) => m.name).join(", ")} can't be used in this workspace any more.
          </Callout>
        )}
      </div>
    </>
  )
}

export const confirmPublic = () =>
  confirm({
    title: "Make this app public?",
    description: (
      <>
        <p>Anyone who has or guesses the link can open it without signing in, including people outside your organization.</p>
        <p>Check that the app has its own login if it shows anything private, and that it doesn't serve files from the workspace it shouldn't.</p>
      </>
    ),
    confirmText: "Make public",
  })

const confirmTurnOff = (site: WebSite) => {
  const domain = site.relay?.customDomain
  return confirm({
    title: `Turn off ${site.name}?`,
    description:
      domain && isDomainOn(domain.status)
        ? `The app stops and its addresses (including ${domain.unicodeDomain}) stop responding. The custom domain comes back with the app when you turn it on again, as long as the Relay has a free slot for it.`
        : "The app stops and its address shows “not found” until it's turned on again. Its settings and logs are kept.",
    confirmText: "Turn off",
  })
}

function SiteForm({ w, site, onDone }: { w: Workspace; site: WebSite | null; onDone: () => void }) {
  const [db, send] = useDbUntilSent()
  const id = React.useId()
  const [spec, setSpec] = React.useState<WebSiteSpec>(() => (site ? specOf(site) : emptySpec(freePort(db, w.id))))
  const [enabled, setEnabled] = React.useState(site?.enabled ?? true)
  const [isDrafting, draft] = useBusy()
  const isOn = db.webSites.some((one) => one.id === site?.id && one.enabled)
  const swap = useSwap(db, enabled && !isOn, site?.id)
  const { relay } = db.webHosting
  const ready = !hasProblems(specProblems(db, w, spec, site?.id))
  const save = async (on: boolean) => {
    const subdomain = spec.subdomain.trim().toLowerCase()
    if (spec.visibility === "public" && site?.visibility !== "public" && !(await confirmPublic())) return null
    if (
      site &&
      subdomain &&
      subdomain !== site.subdomain &&
      !(await confirm({
        title: "Change the address?",
        description: `Links to ${site.url ? shortUrl(site.url) : site.subdomain} stop working. People need the new address.`,
        confirmText: "Change address",
      }))
    )
      return null
    if (site && isOn && !on && !(await confirmTurnOff(site))) return null
    return send(
      saveSite(w.id, site?.id ?? null, {
        ...spec,
        subdomain: site && !subdomain ? site.subdomain : subdomain,
        enabled: on,
        swapSiteId: on ? swap?.chosen : undefined,
      }),
    )
  }
  const saveOff = () =>
    draft(async () => {
      const r = await save(false)
      if (r && toastResult(r, "App saved as turned off")) onDone()
    })
  return (
    <DialogForm
      title={site ? `Edit ${site.name}` : "New web app"}
      description="Run a web app, API or dashboard from this workspace's files, at its own address."
      submitLabel={swap ? (site ? "Swap & save" : "Swap & start") : site ? "Save" : enabled ? "Add app" : "Save as turned off"}
      errorTitle={site ? "Could not save the app" : "Could not add the app"}
      canSubmit={ready && !(enabled && needsVerification(spec, relay)) && (!swap || !!swap.chosen) && !isDrafting}
      save={() => save(enabled)}
      onSaved={() => {
        toast.success(swap ? "Swapped active app — starting now…" : site ? "Saved" : enabled ? "App added. It's starting…" : "App saved as turned off")
        onDone()
      }}
      onCancel={onDone}
    >
      <SiteFields db={db} w={w} value={spec} onChange={setSpec} siteId={site?.id} idPrefix={id} />
      <div className="flex items-start justify-between gap-4 rounded-lg border px-3 py-2.5">
        <div className="text-sm">
          <label htmlFor={`${id}-on`} className="font-medium">
            {site ? "Turned on" : "Start it now"}
          </label>
          <p id={`${id}-on-hint`} className="text-xs text-muted-foreground">
            {isOn
              ? "Saving restarts the app if you changed how it starts. Changing the port or address closes open connections."
              : relay?.isOn
                ? "When off, the app is saved as a draft without using a Relay published-app slot."
                : "When off, the app is saved but doesn't run."}
          </p>
        </div>
        <Switch id={`${id}-on`} checked={enabled} onCheckedChange={setEnabled} aria-describedby={`${id}-on-hint`} />
      </div>
      {swap && (
        <section aria-label="Published app limit" className="space-y-3 rounded-xl border border-amber-600/30 bg-amber-500/8 p-3.5 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="font-medium text-amber-950 dark:text-amber-200">{limitText(swap)}</p>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button type="button" size="sm" variant="outline" disabled={!ready} aria-busy={isDrafting} onClick={() => void saveOff()}>
                Save as turned off
              </Button>
              <UpgradeButton url={swap.upgradeUrl} />
            </div>
          </div>
          <p className="text-xs text-amber-900/90 dark:text-amber-200/90">
            {swap.mine.length ? "Save this app as turned off, or swap it with an active app below." : whyNoSwap(true)}
          </p>
          <Announced>{swap.isGone && CHOICE_GONE}</Announced>
          {swap.mine.length > 0 && <SwapChoices apps={swap.mine} value={swap.chosen} onChange={swap.choose} />}
          {swap.others > 0 && <p className="text-xs text-muted-foreground">{elsewhereText(swap.others)}</p>}
        </section>
      )}
    </DialogForm>
  )
}

function LogsView({ site }: { site: WebSite }) {
  const db = useDb()
  const [busy, run] = useBusy()
  const state = siteState(db, site)
  return (
    <>
      <DialogHeader>
        <DialogTitle className="flex flex-wrap items-center gap-2">
          Logs of {site.name} <SiteStatePill state={state} />
        </DialogTitle>
        <DialogDescription>
          What the app printed, newest at the bottom. Values of secret credentials are hidden. The last {MAX_LOG_LINES.toLocaleString("en")} lines are kept
          until hortus restarts, even after a crash.
        </DialogDescription>
      </DialogHeader>
      <LogPanel name={site.name} path={`/api/web-sites/${site.id}/logs`}>
        <Button
          variant="outline"
          size="sm"
          aria-busy={busy}
          disabled={!canRestartSite(state)}
          onClick={() => void run(() => restartApp(site, db.webHosting.relay))}
        >
          <RotateCwIcon /> Restart app
        </Button>
      </LogPanel>
    </>
  )
}

async function restartApp(site: WebSite, relay: HostingRelay | null) {
  const r = await withPending(`Restarting ${site.name}…`, restartSite(site.id))
  if (!toastResult(r)) return
  if (r.value.state === "running") toast.success(`${site.name} restarted${isAtEdge(site, relay) ? " · Clearing its edge cache" : ""}`)
  else if (r.value.state === "starting") toast.message(`${site.name} restarted but isn't accepting connections yet. If it doesn't come up, check its logs.`)
  else toast.error(`${site.name} stopped right after starting. Check its logs.`)
}

function LogsDialog({ site, onClose }: { site: WebSite | undefined; onClose: () => void }) {
  return (
    <Dialog open={!!site} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-3xl">{site && <LogsView site={site} />}</DialogContent>
    </Dialog>
  )
}

function PurgeForm({ site, onDone }: { site: WebSite; onDone: () => void }) {
  const id = React.useId()
  const [scope, setScope] = React.useState<"site" | "prefix">("site")
  const [prefix, setPrefix] = React.useState("/assets/")
  const [isPurging, setPurging] = React.useState(false)
  const path = prefix.trim()
  const purge = async () => {
    setPurging(true)
    const r = await purgeSiteCache(site.id, scope === "prefix" ? [path] : undefined)
    setPurging(false)
    return r
  }
  return (
    <DialogForm
      icon={<ZapIcon />}
      title={`Purge edge cache · ${site.name}`}
      description="Clear cached responses stored on the Relay edge across both the default address and any custom domain. Restarting the app also purges its cache automatically."
      submitLabel="Purge cache"
      errorTitle="Could not purge the cache"
      canSubmit={scope === "site" || path.startsWith("/")}
      save={purge}
      onSaved={() => {
        toast.success(`Edge cache cleared for ${scope === "prefix" ? path : site.name}`)
        onDone()
      }}
      onCancel={onDone}
    >
      <FieldBlock label="What to clear">
        <RadioCards
          idPrefix={`${id}-scope`}
          value={scope}
          onChange={setScope}
          options={[
            ["site", "Entire app", "Invalidates every cached asset and page for this app."],
            ["prefix", "Specific path prefix", "Only clear URLs starting with a specific path."],
          ]}
          className="grid gap-2"
        />
      </FieldBlock>
      {scope === "prefix" && (
        <FieldBlock
          label="Path prefix"
          htmlFor={`${id}-path`}
          hint="Must start with /. Applies to both default and custom domain URLs. It can miss copies stored under another spelling of the path; “Entire app” clears every copy."
        >
          <Input
            id={`${id}-path`}
            value={prefix}
            onChange={(e) => setPrefix(e.target.value)}
            placeholder="/assets/"
            className="font-mono text-[0.8125rem]"
            autoComplete="off"
            spellCheck={false}
          />
        </FieldBlock>
      )}
      <p role="status" className="text-xs text-muted-foreground empty:hidden">
        {isPurging && "Waiting for the Relay to confirm. This can take up to 40 seconds."}
      </p>
    </DialogForm>
  )
}

const TEXT_TONE: Partial<Record<Tone, string>> = {
  amber: "text-amber-800 dark:text-amber-300",
  rose: "text-rose-700 dark:text-rose-300",
}

function AppLink({ url, text, isRunning }: { url: string; text: string; isRunning: boolean }) {
  if (!isRunning) return <span className="truncate font-mono text-xs text-muted-foreground">{text}</span>
  return (
    <NewTab href={url} className="inline-flex min-w-0 items-center gap-1 font-mono text-xs text-sky-700 underline-offset-2 hover:underline dark:text-sky-400">
      <span className="truncate">{text}</span>
      <ExternalLinkIcon className="size-3 shrink-0" aria-hidden />
    </NewTab>
  )
}

function WwwPill({ domain }: { domain: CustomDomain }) {
  const status = wwwStatus(domain, useDb().webHosting.relay)
  if (!status) return null
  return (
    <Pill tone={status.tone} title={`${wwwAlias(domain.unicodeDomain)}: ${status.label}`}>
      www · {status.label}
    </Pill>
  )
}

function Addresses({ site, onDomain }: { site: WebSite; onDomain: () => void }) {
  const db = useDb()
  const { relay } = db.webHosting
  const isRunning = siteState(db, site) === "running"
  const { customAddress, url } = site
  const domain = site.relay?.customDomain
  const status = domain && domainStatus(domain, relay)
  const primary = customAddress ? { url: `https://${customAddress.domain}`, text: customAddress.unicodeDomain } : url && { url, text: shortUrl(url) }
  return (
    <>
      {primary && (
        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="flex max-w-full items-center gap-0.5">
            <AppLink url={primary.url} text={primary.text} isRunning={isRunning} />
            <CopyButton text={primary.url} label={`Copy address of ${site.name}`} className="size-6" />
          </span>
          {customAddress && domain && status && (
            <>
              <RowButton
                variant="ghost"
                className="h-auto rounded-md p-0"
                title="Manage custom domain and HTTPS details"
                aria-label={`Custom domain ${domain.unicodeDomain}: ${status.label}`}
                onClick={onDomain}
              >
                <Pill tone={status.tone}>{status.label}</Pill>
              </RowButton>
              <WwwPill domain={domain} />
            </>
          )}
          {customAddress && url && (
            <Pill
              className="h-auto min-h-5 max-w-full shrink py-0.5 [overflow-wrap:anywhere] whitespace-normal"
              title="Your default address stays online for previews and webhooks, marked not to be indexed so search engines index only your custom domain."
            >
              {shortUrl(url)} (not indexed)
            </Pill>
          )}
        </div>
      )}
      {!customAddress && domain && status && (
        <div className="mt-1 flex flex-wrap items-center gap-1.5 text-xs">
          <RowButton
            variant="ghost"
            className="h-auto max-w-full shrink flex-wrap justify-start gap-1.5 rounded-md p-0 text-left text-xs font-normal whitespace-normal hover:bg-transparent hover:underline dark:hover:bg-transparent"
            onClick={onDomain}
          >
            <Link2Icon className="size-3 text-muted-foreground" aria-hidden />
            <span className="min-w-0 font-mono [overflow-wrap:anywhere]">{domain.unicodeDomain}</span>
            <Pill tone={status.tone} icon={status.busy && <Spinner decorative className="size-3" />}>
              {status.label}
            </Pill>
          </RowButton>
          <WwwPill domain={domain} />
        </div>
      )}
    </>
  )
}

type RowActions = { onEdit: () => void; onLogs: () => void; onDomain: () => void; onPurge: () => void; onSwap: () => void }

function SiteRow({ site, w, onEdit, onLogs, onDomain, onPurge, onSwap }: { site: WebSite; w: Workspace } & RowActions) {
  const db = useDb()
  const me = useMe()
  const [, run] = useBusy()
  const admin = isWorkspaceAdmin(db, me, w)
  const hosting = hostingOn(db)
  const state = siteState(db, site)
  const { relay } = db.webHosting
  const domain = site.relay?.customDomain
  const https = addressStatus(site, relay, isSysAdmin(me))
  const rejected = relay?.isOn && site.enabled && site.relay?.rejected
  const atEdge = isAtEdge(site, relay)
  const openUrl = site.customAddress ? `https://${site.customAddress.domain}` : site.url
  const hasDomainDialog = admin && (!!domain || (hosting && !!relay?.isOn))
  const credentials = site.credentialIds.map((id) => db.credentials.find((c) => c.id === id)?.name ?? "a credential you can't see")

  const setEnabled = (on: boolean) =>
    run(async () => {
      if (!on && !(await confirmTurnOff(site))) return
      if (on && needsVerification(site, relay)) return void toast.error(webErrorText("relay_public_requires_verification"))
      if (on && appLimitReached(db)) return onSwap()
      toastResult(await setSiteEnabled(site.id, on), on ? "Turned on. It's starting…" : "Turned off")
    })
  const remove = () =>
    run(async () => {
      const ok = await confirm({
        title: `Delete ${site.name}?`,
        description: `The app stops, its address stops working and its logs are deleted. Files in the workspace are not touched.${domain ? ` DNS records aren't deleted automatically: at your DNS provider, delete the TXT record ${domain.dns.txt.name} and the records that point ${domain.domain}${domain.wwwRedirect ? ` and ${wwwAlias(domain.domain)}` : ""} to the Relay.` : ""}`,
        confirmText: "Delete app",
        destructive: true,
      })
      if (ok) toastResult(await deleteSite(site.id), "App deleted")
    })

  return (
    <li className="flex flex-wrap items-start gap-3 px-4 py-3">
      <GlobeIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
      <div className="min-w-0 flex-1 max-sm:basis-[calc(100%-1.75rem)]">
        <p className="flex flex-wrap items-center gap-1.5 text-sm font-medium">
          <span className="break-all">{site.name}</span>
          <VisibilityPill visibility={site.visibility} cacheMode={site.cacheMode} />
          <SiteStatePill state={state} />
          {https && !(site.customAddress && https.tone === "emerald") && <HttpsPill site={site} status={https} />}
        </p>
        <Addresses site={site} onDomain={onDomain} />
        <p className="mt-0.5 line-clamp-2 text-xs break-all text-muted-foreground" title={site.command}>
          Port {site.port} · /workspace{site.cwd === "." ? "" : `/${site.cwd}`} · <span className="font-mono">{site.command}</span>
          {atEdge && ` · ${CACHE_MODE[site.cacheMode].short}`}
        </p>
        {credentials.length > 0 && <p className="mt-0.5 text-xs text-muted-foreground">Credentials: {credentials.join(", ")}</p>}
        {state === "crash_loop" && (
          <p className="mt-1 text-xs text-rose-700 dark:text-rose-300">
            The app keeps exiting
            {site.process?.exitCode != null ? ` (exit code ${site.process.exitCode})` : site.process?.signal ? ` (${site.process.signal})` : ""}, so hortus
            stopped restarting it. Check the logs, fix the problem, then restart it.
          </p>
        )}
        {!site.enabled && site.lastError && <p className="mt-1 text-xs text-amber-800 dark:text-amber-300">{webErrorText(site.lastError)}</p>}
        {rejected && (
          <p className="mt-1 text-xs text-rose-700 dark:text-rose-300">Nobody can reach this app through the Relay. {siteRejectionText(rejected)}</p>
        )}
        {https && TEXT_TONE[https.tone] && <p className={cn("mt-1 text-xs [overflow-wrap:anywhere]", TEXT_TONE[https.tone])}>{https.detail}</p>}
      </div>
      <div className="flex shrink-0 items-center gap-1.5 max-sm:pl-7">
        {hasDomainDialog && (domain || site.visibility === "public") && (
          <RowButton variant="outline" size="sm" aria-label={domain ? `Domain of ${site.name}` : `Custom domain for ${site.name}`} onClick={onDomain}>
            <Link2Icon /> {domain ? "Domain" : "Custom domain"}
          </RowButton>
        )}
        <Button variant="outline" size="sm" aria-label={`Logs of ${site.name}`} onClick={onLogs}>
          <ScrollTextIcon /> Logs
        </Button>
        <RowMenu label={`Actions for ${site.name}`}>
          {openUrl && state === "running" && (
            <DropdownMenuItem asChild>
              <a href={openUrl} target="_blank" rel="noopener noreferrer">
                <ExternalLinkIcon /> Open
              </a>
            </DropdownMenuItem>
          )}
          <DropdownMenuItem disabled={!canRestartSite(state)} onSelect={() => void run(() => restartApp(site, relay))}>
            <RotateCwIcon /> Restart app
          </DropdownMenuItem>
          {admin &&
            hosting &&
            atEdge &&
            site.enabled &&
            (relay!.isConnected ? (
              <DropdownMenuItem onSelect={onPurge}>
                <ZapIcon /> Purge edge cache
              </DropdownMenuItem>
            ) : (
              <UnavailableMenuItem why="The Relay is disconnected.">
                <ZapIcon /> Purge edge cache
              </UnavailableMenuItem>
            ))}
          {hasDomainDialog && (
            <DropdownMenuItem onSelect={onDomain}>
              <Link2Icon /> Custom domain…
            </DropdownMenuItem>
          )}
          {admin && (
            <>
              <DropdownMenuSeparator />
              {hosting && (
                <DropdownMenuItem onSelect={onEdit}>
                  <PencilIcon /> Edit
                </DropdownMenuItem>
              )}
              {(site.enabled || hosting) && (
                <DropdownMenuItem onSelect={() => void setEnabled(!site.enabled)}>
                  <PowerIcon /> {site.enabled ? "Turn off" : "Turn on"}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem variant="destructive" onSelect={() => void remove()}>
                <Trash2Icon /> Delete
              </DropdownMenuItem>
            </>
          )}
        </RowMenu>
      </div>
    </li>
  )
}

function stateTexts(db: Snapshot, site: WebSite): [string, string][] {
  const texts: [string, string][] = [[site.id, `${site.name}: ${SITE_STATE_LABEL[siteState(db, site)]}.`]]
  const address = addressStatus(site, db.webHosting.relay, false)
  if (address) texts.push([`${site.id} address`, `${site.name}: ${address.label}.`])
  const domain = site.relay?.customDomain
  if (domain) texts.push([`${site.id} domain`, `${domain.unicodeDomain}: ${domainStatus(domain, db.webHosting.relay).label}.`])
  return texts
}

export function WebSitesList({ w }: { w: Workspace }) {
  const db = useDb()
  const me = useMe()
  const edit = useEdit<WebSite>()
  const domainEdit = useEdit<WebSite>()
  const purge = useEdit<WebSite>()
  const swap = useEdit<WebSite>()
  const [logsOf, setLogsOf] = React.useState<ID | null>(null)
  const admin = isWorkspaceAdmin(db, me, w)
  const hosting = hostingOn(db)
  const sites = sitesOf(db, w.id)
  const changes = useStateChanges(sites.flatMap((s) => stateTexts(db, s)))
  const domainSite = sites.find((s) => s.id === domainEdit.item?.id)
  const max = db.webHosting.maxSitesPerWorkspace
  const full = sites.length >= max
  const add = admin && hosting && (
    <Button onClick={() => edit.open()} disabled={full} aria-describedby={full ? `web-full-${w.id}` : undefined}>
      <PlusIcon /> New web app
    </Button>
  )
  return (
    <>
      <RelayLimits sites={sites} canChange={admin && hosting} />
      {sites.length === 0 ? (
        <EmptyState
          icon={<GlobeIcon />}
          title="No web apps yet"
          description={
            !hosting
              ? undefined
              : admin
                ? "Add one here, or ask the agent in a session to host what it built."
                : "Ask the agent in a session to host what it built. A Workspace Admin approves it."
          }
          action={add || undefined}
        />
      ) : (
        <>
          {add && (
            <div className="mb-3 flex flex-wrap items-center justify-end gap-x-3 gap-y-1">
              {full && (
                <p id={`web-full-${w.id}`} className="text-xs text-muted-foreground">
                  A workspace can have at most {plural(max, "web app")}.
                </p>
              )}
              {add}
            </div>
          )}
          <p role="status" className="sr-only">
            {changes}
          </p>
          <ul className="divide-y rounded-xl border bg-card">
            {sites.map((site) => (
              <SiteRow
                key={site.id}
                site={site}
                w={w}
                onEdit={() => edit.open(site)}
                onLogs={() => setLogsOf(site.id)}
                onDomain={() => domainEdit.open(site)}
                onPurge={() => purge.open(site)}
                onSwap={() => swap.open(site)}
              />
            ))}
          </ul>
          {!admin && hosting && (
            <p className="mt-2 text-xs text-muted-foreground">
              Only Workspace Admins can add, change, or turn off apps{db.webHosting.relay?.servesCustomDomains ? " and manage custom domains" : ""}. Anyone in
              the workspace can restart apps and read logs.
            </p>
          )}
        </>
      )}
      <FormDialog {...edit.dialog}>
        <SiteForm w={w} site={edit.item} onDone={edit.close} />
      </FormDialog>
      <FormDialog {...domainEdit.dialog} className="sm:max-w-2xl">
        {domainSite && <CustomDomainPanel site={domainSite} onClose={domainEdit.close} />}
      </FormDialog>
      <FormDialog {...purge.dialog} className="sm:max-w-md">
        {purge.item && <PurgeForm site={purge.item} onDone={purge.close} />}
      </FormDialog>
      <Dialog {...swap.dialog}>
        <DialogContent className="max-h-[92svh] overflow-y-auto sm:max-w-lg">{swap.item && <SwapPanel site={swap.item} onDone={swap.close} />}</DialogContent>
      </Dialog>
      <LogsDialog site={sites.find((s) => s.id === logsOf)} onClose={() => setLogsOf(null)} />
    </>
  )
}

function sandboxSummary(db: Snapshot, w: Workspace, box: WebSandbox | undefined, on: number | null): { tone: Tone; label: string; detail: string } {
  if (!box || box.status === "stopped") {
    const restored = restoredOwner(db, w, box?.error)
    if (restored && on !== 0) return { tone: "amber", label: "Stopped", detail: ownerRestoredText(restored, "apps") }
    if (box?.error && !restored) return { tone: "amber", label: "Stopped", detail: webErrorText(box.error) }
    return {
      tone: "neutral",
      label: "Not running",
      detail: on ? "Start it to bring the turned-on apps online." : "It starts by itself when an app is turned on.",
    }
  }
  if (box.status === "starting") return { tone: "sky", label: "Starting", detail: "Apps are reachable in a few seconds." }
  return { tone: "emerald", label: "Running", detail: `Since ${relTime(box.since)}${on === null ? "" : ` · ${plural(on, "app")} turned on`}` }
}

function WebSandboxButtons({ w, box, named }: { w: Workspace; box: WebSandbox | undefined; named?: boolean }) {
  const db = useDb()
  const me = useMe()
  const admin = isWorkspaceAdmin(db, me, w)
  const mine = isMember(db, me, w) && !named
  const whose = mine ? "the web sandbox" : `the web sandbox of ${w.name}`
  return (
    <SandboxButtons
      status={box?.status ?? "stopped"}
      name={mine ? undefined : whose}
      canStart={w.webAppsOn > 0}
      onStart={async () => void toastResult(await webSandbox(w.id, "start"), "Starting…")}
      onRestart={async () => {
        const ok = await confirm({
          title: `Restart ${whose}?`,
          description:
            "Every app in it restarts from scratch and is unavailable for a few seconds. To restart a single app, use Restart app in its menu instead.",
          confirmText: "Restart",
        })
        if (ok) toastResult(await webSandbox(w.id, "reboot"), "Restarting…")
      }}
      onStop={async () => {
        const ok = await confirm({
          title: `Stop ${whose}?`,
          description: `Every app in it goes offline and open connections close. The apps stay turned on and come back when someone starts the sandbox again.${admin ? "" : " Its Workspace Admins are told that a System Admin stopped it."}`,
          confirmText: "Stop",
          destructive: true,
        })
        if (ok) toastResult(await webSandbox(w.id, "stop"), "Web sandbox stopped")
      }}
    />
  )
}

export function WebSandboxPanel({ w }: { w: Workspace }) {
  const db = useDb()
  const me = useMe()
  const box = webSandboxOf(db, w.id)
  const summary = sandboxSummary(db, w, box, w.webAppsOn)
  const can = isWorkspaceAdmin(db, me, w) || isSysAdmin(me)
  const { cpus, memMb } = db.webHosting
  return (
    <div className="rounded-xl border bg-card px-4 py-3">
      <div className="flex flex-wrap items-center gap-3">
        <ServerIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <div className="min-w-0 flex-1">
          <h2 className="flex flex-wrap items-center gap-1.5 text-sm font-medium">
            Web sandbox
            <Pill tone={summary.tone} icon={box?.status === "starting" ? <Spinner decorative className="size-3" /> : undefined}>
              {summary.label}
            </Pill>
          </h2>
          <p className="text-xs text-muted-foreground">{summary.detail}</p>
          <p role="status" className="sr-only">
            Web sandbox: {summary.label}.
          </p>
        </div>
        {can && hostingOn(db) && <WebSandboxButtons w={w} box={box} />}
      </div>
      <p className="mt-2 border-t pt-2 text-xs text-muted-foreground">
        All apps in this workspace share one sandbox with {plural(cpus, "CPU core")} and {memMb >= 1024 ? `${+(memMb / 1024).toFixed(1)} GB` : `${memMb} MB`} of
        memory. It can read and change /workspace, but not caches, uploads or members' home folders.
      </p>
    </div>
  )
}

export function WebSandboxesList() {
  const db = useDb()
  const boxes = db.webSandboxes.filter((b) => db.workspaces.some((w) => w.id === b.workspaceId))
  if (boxes.length === 0) return <EmptyState icon={<ServerIcon />} title="No web sandboxes are running." />
  return (
    <ul className="divide-y rounded-xl border bg-card">
      {boxes.map((box) => {
        const w = db.workspaces.find((x) => x.id === box.workspaceId)!
        const summary = sandboxSummary(db, w, box, null)
        const publicApps = box.apps.filter((app) => app.visibility === "public").length
        return (
          <li key={box.workspaceId} className="flex flex-wrap items-center gap-3 px-4 py-3">
            <ServerIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <div className="min-w-0 flex-1">
              <p className="flex flex-wrap items-center gap-1.5 text-sm font-medium">
                <Link to={`/settings/workspace/${w.id}/web`} className="break-all hover:underline">
                  {w.name}
                </Link>
                <Pill tone={summary.tone}>{summary.label}</Pill>
                {publicApps > 0 && <Pill tone="amber">{publicApps} public</Pill>}
              </p>
              <p className="text-xs text-muted-foreground">
                {ownerLabel(db, w)} · {box.apps.map((app) => app.name).join(", ") || "no apps turned on"} · {summary.detail}
              </p>
            </div>
            {hostingOn(db) && <WebSandboxButtons w={w} box={box} named />}
          </li>
        )
      })}
    </ul>
  )
}
