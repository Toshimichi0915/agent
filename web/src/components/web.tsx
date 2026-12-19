import { cn } from "cn"
import {
  EraserIcon,
  ExternalLinkIcon,
  GlobeIcon,
  LinkIcon,
  LockIcon,
  PencilIcon,
  PlusIcon,
  PowerIcon,
  RotateCwIcon,
  ScrollTextIcon,
  ServerIcon,
  Trash2Icon,
} from "lucide-react"
import * as React from "react"
import { Link } from "react-router"

import { wwwAlias } from "@shared/domains"
import { MAX_LOG_LINES } from "@shared/web"
import { ownerRestoredText, siteRejectionText, webErrorText } from "@shared/wording"
import { CustomDomainPanel } from "@/components/custom-domain"
import { DialogForm, FieldBlock, FormDialog, RadioCards, StringListEditor, useEdit, type Pending } from "@/components/editors"
import { RetryCertificate } from "@/components/relay"
import { Affixed, LogPanel, SandboxButtons, useStateChanges } from "@/components/sandbox"
import { ResourceChecklist } from "@/components/sessions"
import { Callout, CopyButton, EmptyState, Pill, RowButton, RowMenu, StatusPill, toastResult, UnavailableMenuItem, type Tone } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { useBusy } from "@/hooks/use-busy"
import { deleteSite, purgeSiteCache, restartSite, saveSite, setSiteEnabled, webSandbox } from "@/lib/actions"
import { plural, relTime } from "@/lib/format"
import { envCredentials, isMember, isSysAdmin, isWorkspaceAdmin, ownerLabel, restoredOwner, unavailableAccess } from "@/lib/perms"
import { addressStatus, domainStatus, wwwStatus, type Status } from "@/lib/relay"
import { confirm, useDb, useMe } from "@/lib/store"
import { toast, withPending } from "@/lib/toast"
import type { CacheMode, ID, Snapshot, WebSandbox, WebSite, WebSiteSpec, Workspace } from "@/lib/types"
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

function VisibilityPill({ visibility }: { visibility: WebSite["visibility"] }) {
  return visibility === "public" ? (
    <Pill tone="amber" icon={<GlobeIcon aria-hidden />}>
      Public
    </Pill>
  ) : (
    <Pill icon={<LockIcon aria-hidden />}>Members only</Pill>
  )
}

const VISIBILITY = [
  ["private", "Workspace members", "People in this workspace, after signing in to hortus."],
  ["public", "Anyone with the link", "No sign-in. Search engines and strangers can reach it."],
] as const

export function SiteFields({
  w,
  value,
  onChange,
  siteId,
  idPrefix,
  disabled,
  offered,
}: {
  w: Workspace
  value: WebSiteSpec
  onChange: (v: WebSiteSpec) => void
  siteId?: ID
  idPrefix: string
  disabled?: boolean
  offered?: ID[]
}) {
  const db = useDb()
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
        error={value.name.trim() ? problems.name : null}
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
        error={value.command.trim() ? problems.command : null}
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
          placeholder={siteId ? db.webSites.find((s) => s.id === siteId)?.subdomain : "automatic"}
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
      {value.visibility === "public" && (
        <Callout tone="amber" title="Public apps are on the open internet">
          hortus limits how fast visitors can send requests, but mistakes in the app itself, such as a missing login or serving files it shouldn't, are open to
          everyone. Don't give a public app credentials it doesn't need, and keep sensitive work in a separate workspace.
          {db.webHosting.relay?.servesPublicApps &&
            " This server's relay serves public apps, so its operator can read what visitors and the app send each other."}
        </Callout>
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

const confirmTurnOff = (site: WebSite) =>
  confirm({
    title: `Turn off ${site.name}?`,
    description: "The app stops and its address shows “not found” until it's turned on again. Its settings and logs are kept.",
    confirmText: "Turn off",
  })

const CACHE_MODES = [
  ["static_assets", "Files that rarely change", "Images, fonts, scripts and styles. Right for most apps."],
  ["respect_origin", "Only what the app allows", "Responses whose Cache-Control header says that they may be stored."],
  ["bypass", "Nothing", "Every request goes to the app."],
] as const

function SiteForm({ w, site, onDone }: { w: Workspace; site: WebSite | null; onDone: () => void }) {
  const db = useDb()
  const id = React.useId()
  const [spec, setSpec] = React.useState<WebSiteSpec>(() => (site ? specOf(site) : emptySpec(freePort(db, w.id))))
  const [enabled, setEnabled] = React.useState(site?.enabled ?? true)
  const [cacheMode, setCacheMode] = React.useState<CacheMode>(site?.cacheMode ?? "static_assets")
  const relay = db.webHosting.relay
  const ready = !hasProblems(specProblems(db, w, spec, site?.id))
  const save = async () => {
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
    if (site?.enabled && !enabled && !(await confirmTurnOff(site))) return null
    return saveSite(w.id, site?.id ?? null, { ...spec, cacheMode, subdomain: site && !subdomain ? site.subdomain : subdomain, enabled })
  }
  return (
    <DialogForm
      title={site ? `Edit ${site.name}` : "New web app"}
      description="Run a web app, API or dashboard from this workspace's files, at its own address."
      submitLabel={site ? "Save" : "Add app"}
      errorTitle={site ? "Could not save the app" : "Could not add the app"}
      canSubmit={ready}
      save={save}
      onSaved={() => {
        toast.success(site ? "Saved" : enabled ? "App added. It's starting…" : "App added")
        onDone()
      }}
      onCancel={onDone}
    >
      <SiteFields w={w} value={spec} onChange={setSpec} siteId={site?.id} idPrefix={id} />
      {spec.visibility === "public" && relay?.servesPublicApps && (
        <FieldBlock
          label="What the relay keeps copies of"
          hint="Visitors get copies faster, but see a changed file only once its copy has run out or was cleared."
        >
          <RadioCards idPrefix={`${id}-cache`} value={cacheMode} onChange={setCacheMode} options={CACHE_MODES} className="grid gap-2" />
        </FieldBlock>
      )}
      {spec.visibility === "public" && !site && relay && !relay.noCustomDomains && (
        <p className="text-xs text-muted-foreground">To use a domain of your own, add the app first, then choose Custom domain in its menu.</p>
      )}
      <div className="flex items-start justify-between gap-4 rounded-lg border px-3 py-2.5">
        <div className="text-sm">
          <label htmlFor={`${id}-on`} className="font-medium">
            {site ? "Turned on" : "Start it now"}
          </label>
          <p id={`${id}-on-hint`} className="text-xs text-muted-foreground">
            {site?.enabled
              ? "Saving restarts the app if you changed how it starts. Changing the port or address closes open connections."
              : "When off, the app is saved but doesn't run."}
          </p>
        </div>
        <Switch id={`${id}-on`} checked={enabled} onCheckedChange={setEnabled} aria-describedby={`${id}-on-hint`} />
      </div>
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
        <Button variant="outline" size="sm" aria-busy={busy} disabled={!canRestartSite(state)} onClick={() => void run(() => restartApp(site))}>
          <RotateCwIcon /> Restart app
        </Button>
      </LogPanel>
    </>
  )
}

async function restartApp(site: WebSite) {
  const r = await withPending(`Restarting ${site.name}…`, restartSite(site.id))
  if (!toastResult(r)) return
  if (r.value.state === "running") toast.success(`${site.name} restarted`)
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
  const [scope, setScope] = React.useState<"site" | "paths">("site")
  const [paths, setPaths] = React.useState<string[]>([])
  const [isClearing, setClearing] = React.useState(false)
  const pending = React.useRef<Pending<string>>(null)
  const clear = async (prefixes?: string[]) => {
    setClearing(true)
    const r = await purgeSiteCache(site.id, prefixes)
    setClearing(false)
    return r
  }
  const save = async () => {
    if (scope === "site") return clear()
    const all = pending.current!.flush()
    if (all?.length === 0) return { ok: false as const, error: "Add at least one path." }
    return all && clear(all)
  }
  return (
    <DialogForm
      title={`Clear cached copies of ${site.name}`}
      description="The relay keeps copies of some of the app's files. Clear them when visitors still see an old version. The relay then gets new ones from the app."
      submitLabel="Clear copies"
      errorTitle="Could not clear the copies"
      save={save}
      onSaved={() => {
        toast.success("Cached copies cleared")
        onDone()
      }}
      onCancel={onDone}
    >
      <FieldBlock label="Which copies">
        <RadioCards
          idPrefix={`${id}-scope`}
          value={scope}
          onChange={setScope}
          options={[
            ["site", "All of this app's copies"],
            ["paths", "Only those under certain paths"],
          ]}
          className="grid gap-2 sm:grid-cols-2"
        />
      </FieldBlock>
      {scope === "paths" && (
        <FieldBlock
          label="Paths"
          hint="Clears every address that starts with one of these. It can miss copies that were stored under another spelling of the same path. To clear every copy for certain, choose all of them."
        >
          <StringListEditor ref={pending} value={paths} onChange={setPaths} placeholder="/assets/" label="Path to clear" />
        </FieldBlock>
      )}
      <p role="status" className="text-xs text-muted-foreground">
        {isClearing && "Waiting for the relay to confirm. This can take up to 40 seconds."}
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
    <a
      href={url}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex min-w-0 items-center gap-1 font-mono text-xs text-sky-700 underline-offset-2 hover:underline dark:text-sky-400"
    >
      <span className="truncate">{text}</span>
      <ExternalLinkIcon className="size-3 shrink-0" aria-hidden />
      <span className="sr-only">(opens in a new tab)</span>
    </a>
  )
}

function Detail({ status, lead }: { status: Status; lead?: string }) {
  return (
    <p className={cn("text-xs [overflow-wrap:anywhere]", TEXT_TONE[status.tone] ?? "text-muted-foreground")}>
      {lead && <span className="font-medium">{lead} </span>}
      {status.detail}
    </p>
  )
}

function RelayState({ site, onDomain }: { site: WebSite; onDomain: () => void }) {
  const db = useDb()
  const isAdmin = isSysAdmin(useMe())
  const id = React.useId()
  const relay = db.webHosting.relay
  const address = addressStatus(site, relay, isAdmin)
  const certificate = address && isAdmin && !site.relay?.edge && site.relay?.certificate
  const domain = site.relay?.customDomain
  const status = domain && domainStatus(site, domain, relay)
  const www = domain && wwwStatus(domain, relay)
  const rejected = site.enabled && site.relay?.rejected
  if (!rejected && !address && !domain) return null
  return (
    <div id={id} className="basis-full space-y-2 pl-7 outline-none">
      {rejected && <p className="text-xs text-rose-700 dark:text-rose-300">Nobody can reach this app through the relay. {siteRejectionText(rejected)}</p>}
      {address && <Detail status={address} lead={address.tone === "emerald" ? undefined : `${address.label}.`} />}
      {certificate && <RetryCertificate certificate={certificate} heir={id} />}
      {domain && status && (
        <div className="space-y-1 border-t pt-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <AppLink url={`https://${domain.domain}`} text={domain.unicodeDomain} isRunning={!!site.customAddress && siteState(db, site) === "running"} />
            <StatusPill {...status} />
            <RowButton variant="outline" size="xs" aria-label={`Details of ${domain.unicodeDomain}`} onClick={onDomain}>
              {domain.status === "pending_dns" ? "DNS records" : "Details"}
            </RowButton>
          </div>
          {status.tone !== "emerald" && <Detail status={status} />}
          {www && www.tone !== "emerald" && domain.status !== "pending_dns" && <Detail status={www} lead={`${wwwAlias(domain.unicodeDomain)}:`} />}
        </div>
      )}
    </div>
  )
}

type RowActions = { onEdit: () => void; onLogs: () => void; onDomain: () => void; onPurge: () => void }

function SiteRow({ site, w, onEdit, onLogs, onDomain, onPurge }: { site: WebSite; w: Workspace } & RowActions) {
  const db = useDb()
  const me = useMe()
  const [, run] = useBusy()
  const admin = isWorkspaceAdmin(db, me, w)
  const hosting = hostingOn(db)
  const state = siteState(db, site)
  const relay = db.webHosting.relay
  const domain = site.relay?.customDomain
  const isPublic = site.visibility === "public"
  const noDomain = isPublic ? relay?.noCustomDomains : "Only apps that are open to anyone can have one."
  const credentials = site.credentialIds.map((id) => db.credentials.find((c) => c.id === id)?.name ?? "a credential you can't see")

  const setEnabled = (on: boolean) =>
    run(async () => {
      if (!on && !(await confirmTurnOff(site))) return
      toastResult(await setSiteEnabled(site.id, on), on ? "Turned on. It's starting…" : "Turned off")
    })
  const remove = () =>
    run(async () => {
      const ok = await confirm({
        title: `Delete ${site.name}?`,
        description: "The app stops, its address stops working and its logs are deleted. Files in the workspace are not touched.",
        confirmText: "Delete app",
        destructive: true,
      })
      if (ok) toastResult(await deleteSite(site.id), "App deleted")
    })

  return (
    <li className="flex flex-wrap items-start gap-3 px-4 py-3">
      <GlobeIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-1.5 text-sm font-medium">
          <span className="break-all">{site.name}</span>
          <VisibilityPill visibility={site.visibility} />
          <SiteStatePill state={state} />
        </p>
        {site.url && (
          <span className="mt-0.5 flex max-w-full items-center gap-0.5">
            <AppLink url={site.url} text={shortUrl(site.url)} isRunning={state === "running"} />
            <CopyButton text={site.url} label={`Copy address of ${site.name}`} className="size-6" />
          </span>
        )}
        <p className="mt-0.5 line-clamp-2 text-xs break-all text-muted-foreground" title={site.command}>
          Port {site.port} · /workspace{site.cwd === "." ? "" : `/${site.cwd}`} · <span className="font-mono">{site.command}</span>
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
        {!domain && site.customAddress && (
          <span className="mt-0.5 flex">
            <AppLink url={`https://${site.customAddress.domain}`} text={site.customAddress.unicodeDomain} isRunning={state === "running"} />
          </span>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button variant="outline" size="sm" aria-label={`Logs of ${site.name}`} onClick={onLogs}>
          <ScrollTextIcon /> Logs
        </Button>
        <RowMenu label={`Actions for ${site.name}`}>
          {site.url && state === "running" && (
            <DropdownMenuItem asChild>
              <a href={site.url} target="_blank" rel="noopener noreferrer">
                <ExternalLinkIcon /> Open
              </a>
            </DropdownMenuItem>
          )}
          <DropdownMenuItem disabled={!canRestartSite(state)} onSelect={() => void run(() => restartApp(site))}>
            <RotateCwIcon /> Restart app
          </DropdownMenuItem>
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
              {hosting && (relay?.isOn || domain) && (
                <>
                  {domain || !noDomain ? (
                    <DropdownMenuItem onSelect={onDomain}>
                      <LinkIcon /> Custom domain
                    </DropdownMenuItem>
                  ) : (
                    <UnavailableMenuItem why={noDomain}>
                      <LinkIcon /> Custom domain
                    </UnavailableMenuItem>
                  )}
                  {relay?.servesPublicApps && isPublic && site.enabled && (
                    <DropdownMenuItem onSelect={onPurge}>
                      <EraserIcon /> Clear cached copies
                    </DropdownMenuItem>
                  )}
                </>
              )}
              <DropdownMenuItem variant="destructive" onSelect={() => void remove()}>
                <Trash2Icon /> Delete
              </DropdownMenuItem>
            </>
          )}
        </RowMenu>
      </div>
      <RelayState site={site} onDomain={onDomain} />
    </li>
  )
}

function stateTexts(db: Snapshot, site: WebSite): [string, string][] {
  const texts: [string, string][] = [[site.id, `${site.name}: ${SITE_STATE_LABEL[siteState(db, site)]}.`]]
  const address = addressStatus(site, db.webHosting.relay, false)
  if (address) texts.push([`${site.id} address`, `${site.name}: ${address.label}.`])
  const domain = site.relay?.customDomain
  if (domain) texts.push([`${site.id} domain`, `${domain.unicodeDomain}: ${domainStatus(site, domain, db.webHosting.relay).label}.`])
  return texts
}

export function WebSitesList({ w }: { w: Workspace }) {
  const db = useDb()
  const me = useMe()
  const edit = useEdit<WebSite>()
  const domainEdit = useEdit<WebSite>()
  const purge = useEdit<WebSite>()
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
              />
            ))}
          </ul>
          {!admin && hosting && (
            <p className="mt-2 text-xs text-muted-foreground">
              Only Workspace Admins can add, change or turn off apps. Anyone in the workspace can restart them and read their logs.
            </p>
          )}
        </>
      )}
      <FormDialog {...edit.dialog}>
        <SiteForm w={w} site={edit.item} onDone={edit.close} />
      </FormDialog>
      <FormDialog {...domainEdit.dialog}>{domainSite && <CustomDomainPanel site={domainSite} onClose={domainEdit.close} />}</FormDialog>
      <FormDialog {...purge.dialog}>{purge.item && <PurgeForm site={purge.item} onDone={purge.close} />}</FormDialog>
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
