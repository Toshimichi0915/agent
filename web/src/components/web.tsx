import { cn } from "cn"
import {
  CirclePlayIcon,
  CircleStopIcon,
  ExternalLinkIcon,
  GlobeIcon,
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

import { MAX_LOG_LINES } from "@shared/web"
import { webErrorText } from "@shared/wording"
import { DialogForm, FieldBlock, FormDialog, RadioCards, useEdit } from "@/components/editors"
import { ResourceChecklist } from "@/components/sessions"
import { Callout, CopyButton, EmptyState, Pill, RowButton, RowMenu, toastResult, type Tone } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { InputGroup, InputGroupAddon } from "@/components/ui/input-group"
import { Spinner } from "@/components/ui/spinner"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { useBusy } from "@/hooks/use-busy"
import { deleteSite, restartSite, saveSite, setSiteEnabled, siteLogs, webSandbox } from "@/lib/actions"
import { focusOrHeir } from "@/lib/focus"
import { clockTime, fullTime, plural, relTime } from "@/lib/format"
import { isMember, isSysAdmin, isWorkspaceAdmin, ownerLabel, unavailableAccess } from "@/lib/perms"
import { confirm, useDb, useMe } from "@/lib/store"
import { dismissToast, toast } from "@/lib/toast"
import type { ID, SiteLogLine, WebSandbox, WebSite, WebSiteSpec, Workspace } from "@/lib/types"
import {
  canRestartSite,
  emptySpec,
  freePort,
  hasProblems,
  hostingOn,
  shortUrl,
  SITE_STATE_LABEL,
  siteCredentials,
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

function Affixed({ before, after, ...input }: React.ComponentProps<"input"> & { before?: string; after?: string }) {
  return (
    <InputGroup>
      {before && <InputGroupAddon className="font-mono text-xs font-normal">{before}</InputGroupAddon>}
      <input
        data-slot="input-group-control"
        className="h-full min-w-0 flex-1 bg-transparent px-2.5 font-mono text-[0.8125rem] outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed"
        {...input}
      />
      {after && (
        <InputGroupAddon align="inline-end" className="max-w-[60%] min-w-0 font-mono text-xs font-normal">
          <span className="truncate">{after}</span>
        </InputGroupAddon>
      )}
    </InputGroup>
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
  const usable = siteCredentials(db, w).filter((c) => !offered || offered.includes(c.id))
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

function SiteForm({ w, site, onDone }: { w: Workspace; site: WebSite | null; onDone: () => void }) {
  const db = useDb()
  const id = React.useId()
  const [spec, setSpec] = React.useState<WebSiteSpec>(() => (site ? specOf(site) : emptySpec(freePort(db, w.id))))
  const [enabled, setEnabled] = React.useState(site?.enabled ?? true)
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
    return saveSite(w.id, site?.id ?? null, { ...spec, subdomain: site && !subdomain ? site.subdomain : subdomain, enabled })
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

const logTime = (iso: string) =>
  new Date(iso).toDateString() === new Date().toDateString()
    ? clockTime(iso)
    : `${new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" })} ${clockTime(iso)}`

function useSiteLogs(siteId: ID) {
  const [lines, setLines] = React.useState<SiteLogLine[]>([])
  const [failure, setFailure] = React.useState<string | null>(null)
  const [loaded, setLoaded] = React.useState(false)
  React.useEffect(() => {
    let after = 0
    let timer = 0
    let alive = true
    const poll = async (): Promise<void> => {
      const r = await siteLogs(siteId, after)
      if (!alive) return
      if (!r.ok) setFailure(r.error)
      else if (r.value.next <= after) {
        after = 0
        setLines([])
        return poll()
      } else {
        setFailure(null)
        after = r.value.next - 1
        const fresh = r.value.lines
        if (fresh.length) setLines((old) => [...old, ...fresh].slice(-MAX_LOG_LINES))
      }
      setLoaded(true)
      timer = window.setTimeout(() => void poll(), 2000)
    }
    void poll()
    return () => {
      alive = false
      clearTimeout(timer)
    }
  }, [siteId])
  return { lines, failure, loaded }
}

function LogsView({ site }: { site: WebSite }) {
  const db = useDb()
  const [busy, run] = useBusy()
  const { lines, failure, loaded } = useSiteLogs(site.id)
  const [errorsOnly, setErrorsOnly] = React.useState(false)
  const box = React.useRef<HTMLDivElement>(null)
  const stick = React.useRef(true)
  const shown = errorsOnly ? lines.filter((l) => l.stream === "err") : lines
  const state = siteState(db, site)
  React.useLayoutEffect(() => {
    if (box.current && stick.current) box.current.scrollTop = box.current.scrollHeight
  }, [shown.length, errorsOnly])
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
      <label className="flex w-fit items-center gap-2 text-[0.8125rem]">
        <Switch checked={errorsOnly} onCheckedChange={setErrorsOnly} /> Error output only
      </label>
      {failure && (
        <p role="alert" className="text-[0.8125rem] text-destructive">
          {failure}
        </p>
      )}
      <div
        ref={box}
        tabIndex={0}
        role="log"
        aria-live="off"
        aria-label={`Logs of ${site.name}`}
        onScroll={(e) => {
          const el = e.currentTarget
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24
        }}
        className="max-h-[55dvh] min-h-48 overflow-auto rounded-lg border bg-zinc-950 px-3 py-2 font-mono text-xs leading-relaxed text-zinc-100 outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        {!loaded ? (
          <p className="text-zinc-400">Loading…</p>
        ) : shown.length === 0 ? (
          <p className="text-zinc-400">{errorsOnly ? "No error output." : "Nothing yet."}</p>
        ) : (
          shown.map((l) => (
            <div key={l.seq} className="flex gap-3 whitespace-pre-wrap">
              <span className="shrink-0 text-zinc-500 select-none" title={fullTime(l.at)}>
                {logTime(l.at)}
              </span>
              <span className={cn("min-w-0 break-all", l.stream === "err" && "text-rose-300")}>
                {l.stream === "err" && <span className="sr-only">Error output: </span>}
                {l.text}
              </span>
            </div>
          ))
        )}
      </div>
      <DialogFooter className="flex-row flex-wrap justify-end gap-2">
        <CopyButton text={shown.map((l) => `${l.at}  ${l.text}`).join("\n")} label={errorsOnly ? "Copy error output" : "Copy logs"} />
        <Button variant="outline" size="sm" aria-busy={busy} disabled={!canRestartSite(state)} onClick={() => void run(() => restartApp(site))}>
          <RotateCwIcon /> Restart app
        </Button>
      </DialogFooter>
    </>
  )
}

async function restartApp(site: WebSite) {
  const pending = toast.message(`Restarting ${site.name}…`)
  const r = await restartSite(site.id)
  dismissToast(pending)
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

function SiteRow({ site, w, onEdit, onLogs }: { site: WebSite; w: Workspace; onEdit: () => void; onLogs: () => void }) {
  const db = useDb()
  const me = useMe()
  const [, run] = useBusy()
  const admin = isWorkspaceAdmin(db, me, w)
  const hosting = hostingOn(db)
  const state = siteState(db, site)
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
            {state === "running" ? (
              <a
                href={site.url}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex min-w-0 items-center gap-1 font-mono text-xs text-sky-700 underline-offset-2 hover:underline dark:text-sky-400"
              >
                <span className="truncate">{shortUrl(site.url)}</span>
                <ExternalLinkIcon className="size-3 shrink-0" aria-hidden />
                <span className="sr-only">(opens in a new tab)</span>
              </a>
            ) : (
              <span className="truncate font-mono text-xs text-muted-foreground">{shortUrl(site.url)}</span>
            )}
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

function useStateChanges(states: [ID, string][]): string {
  const key = JSON.stringify(states)
  const previous = React.useRef<Map<ID, string> | null>(null)
  const [changes, setChanges] = React.useState("")
  React.useEffect(() => {
    const now = JSON.parse(key) as [ID, string][]
    const before = previous.current
    previous.current = new Map(now)
    const changed = before ? now.filter(([id, text]) => before.has(id) && before.get(id) !== text).map(([, text]) => text) : []
    if (changed.length) setChanges(changed.join(" "))
  }, [key])
  return changes
}

export function WebSitesList({ w }: { w: Workspace }) {
  const db = useDb()
  const me = useMe()
  const edit = useEdit<WebSite>()
  const [logsOf, setLogsOf] = React.useState<ID | null>(null)
  const admin = isWorkspaceAdmin(db, me, w)
  const hosting = hostingOn(db)
  const sites = sitesOf(db, w.id)
  const changes = useStateChanges(sites.map((s) => [s.id, `${s.name}: ${SITE_STATE_LABEL[siteState(db, s)]}.`]))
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
              <SiteRow key={site.id} site={site} w={w} onEdit={() => edit.open(site)} onLogs={() => setLogsOf(site.id)} />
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
      <LogsDialog site={sites.find((s) => s.id === logsOf)} onClose={() => setLogsOf(null)} />
    </>
  )
}

function sandboxSummary(box: WebSandbox | undefined, on: number | null): { tone: Tone; label: string; detail: string } {
  if (!box || box.status === "stopped") {
    if (box?.error) return { tone: "amber", label: "Stopped", detail: webErrorText(box.error) }
    return {
      tone: "neutral",
      label: "Not running",
      detail: on ? "Start it to bring the turned-on apps online." : "It starts by itself when an app is turned on.",
    }
  }
  if (box.status === "starting") return { tone: "sky", label: "Starting", detail: "Apps are reachable in a few seconds." }
  return { tone: "emerald", label: "Running", detail: `Since ${relTime(box.since)}${on === null ? "" : ` · ${plural(on, "app")} turned on`}` }
}

function SandboxButtons({ w, box, named }: { w: Workspace; box: WebSandbox | undefined; named?: boolean }) {
  const db = useDb()
  const me = useMe()
  const [busy, run] = useBusy()
  const member = isMember(db, me, w)
  const admin = isWorkspaceAdmin(db, me, w)
  const live = !!box && box.status !== "stopped"
  const whose = member && !named ? "the web sandbox" : `the web sandbox of ${w.name}`
  const wrap = React.useRef<HTMLSpanElement>(null)
  const groupId = React.useId()
  const toButton = () => {
    const el = wrap.current
    const target = el?.querySelector<HTMLElement>("button:not(:disabled)") ?? el?.closest("li, section")?.querySelector<HTMLElement>("a, h2")
    if (target) focusOrHeir(target)
  }
  React.useEffect(() => {
    if (document.activeElement === wrap.current) toButton()
  }, [box?.status])

  const start = () => run(async () => void toastResult(await webSandbox(w.id, "start"), "Starting…"))
  const restart = () =>
    run(async () => {
      const ok = await confirm({
        title: `Restart ${whose}?`,
        description:
          "Every app in it restarts from scratch and is unavailable for a few seconds. To restart a single app, use Restart app in its menu instead.",
        confirmText: "Restart",
      })
      if (ok) toastResult(await webSandbox(w.id, "reboot"), "Restarting…")
    })
  const stop = () =>
    run(async () => {
      const ok = await confirm({
        title: `Stop ${whose}?`,
        description: `Every app in it goes offline and open connections close. The apps stay turned on and come back when someone starts the sandbox again.${admin ? "" : " Its Workspace Admins are told that a System Admin stopped it."}`,
        confirmText: "Stop",
        destructive: true,
      })
      if (ok) toastResult(await webSandbox(w.id, "stop"), "Web sandbox stopped")
    })

  const label = (verb: string) => (member && !named ? undefined : `${verb} ${whose}`)
  return (
    <span
      ref={wrap}
      id={groupId}
      tabIndex={-1}
      className="flex shrink-0 flex-wrap items-center gap-1.5 outline-none"
      onFocus={(e) => e.target === e.currentTarget && setTimeout(toButton)}
    >
      {!live ? (
        <RowButton
          key="start"
          variant="outline"
          size="sm"
          heir={groupId}
          aria-busy={busy}
          disabled={w.webAppsOn === 0}
          aria-label={label("Start")}
          onClick={() => void start()}
        >
          <CirclePlayIcon /> Start
        </RowButton>
      ) : (
        <>
          <RowButton
            key="restart"
            variant="outline"
            size="sm"
            heir={groupId}
            aria-busy={busy}
            disabled={box.status === "starting"}
            aria-label={label("Restart")}
            onClick={() => void restart()}
          >
            <RotateCwIcon /> Restart
          </RowButton>
          <RowButton key="stop" variant="outline" size="sm" heir={groupId} aria-busy={busy} aria-label={label("Stop")} onClick={() => void stop()}>
            <CircleStopIcon /> Stop
          </RowButton>
        </>
      )}
    </span>
  )
}

export function WebSandboxPanel({ w }: { w: Workspace }) {
  const db = useDb()
  const me = useMe()
  const box = webSandboxOf(db, w.id)
  const summary = sandboxSummary(box, w.webAppsOn)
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
        {can && hostingOn(db) && <SandboxButtons w={w} box={box} />}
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
        const summary = sandboxSummary(box, null)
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
            {hostingOn(db) && <SandboxButtons w={w} box={box} named />}
          </li>
        )
      })}
    </ul>
  )
}
