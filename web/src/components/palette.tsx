import { useCommandState } from "cmdk"
import { cn } from "cn"
import {
  ArrowRightIcon,
  CalendarClockIcon,
  ContainerIcon,
  DatabaseIcon,
  FolderIcon,
  GlobeIcon,
  HistoryIcon,
  InboxIcon,
  LockIcon,
  PaperclipIcon,
  PlusIcon,
  SearchIcon,
  SparklesIcon,
  SquarePenIcon,
  SquareTerminalIcon,
  UserIcon,
  UsersIcon,
  XIcon,
} from "lucide-react"
import * as React from "react"
import { useMatch, useNavigate } from "react-router"

import { DocumentPreview, SourceKindIcon, type PreviewTarget } from "@/components/document-preview"
import { StatusIcon } from "@/components/sessions"
import { Pill } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { Command, CommandDialog, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command"
import { Kbd, KbdGroup } from "@/components/ui/kbd"
import { Spinner } from "@/components/ui/spinner"
import { searchUrl } from "@/lib/actions"
import { api, type Result } from "@/lib/api"
import { plural, relTime, shortTime } from "@/lib/format"
import { highlightParts, matchDestinations, parsePaletteQuery, type Destination } from "@/lib/palette"
import { atWorkspaceLimit, isSysAdmin, myWorkspaces } from "@/lib/perms"
import { showServices } from "@/lib/services"
import { liveStatusLabel, workingInBackground } from "@/lib/sessions"
import { useDb, useMe } from "@/lib/store"
import type { SearchDegradedReason, SearchDocumentHit, SearchResult, SearchScope, SearchSessionHit, SearchTypes, Session, Workspace } from "@/lib/types"
import { closePalette, lastWorkspaceId, MOD, openNewWorkspace, openPalette, previewFromPalette, useUi } from "@/lib/ui"
import { showWebApps } from "@/lib/web"
import { ACCOUNT, ADMIN, MINE, workspaceNav } from "@/pages/settings/nav"

const TYPING_PAUSE_MS = 250
const SEARCHING_NOTICE_MS = 150

const CATEGORIES: [SearchTypes, string][] = [
  ["all", "All"],
  ["sessions", "Sessions"],
  ["data_sources", "Data sources"],
]

const DEGRADED: Record<SearchDegradedReason, string> = {
  paused: "Showing keyword matches only — hortus is paused.",
  budget_cap: "Showing keyword matches only — today's server spending limit was reached.",
  downloading_model: "Showing keyword matches while the local search model finishes downloading…",
  unavailable: "Showing keyword matches only — semantic search is currently unavailable.",
  rate_limited: "Showing keyword matches only — search rate limit reached briefly.",
  timeout: "Showing keyword matches only — semantic search timed out.",
  backfilling: "Search index is still updating — recent documents may only match by keyword for now.",
}

function useMemberWorkspace(): Workspace | undefined {
  const db = useDb()
  const mine = myWorkspaces(db, useMe())
  const page = useMatch("/w/:wid/*")
  const settings = useMatch("/settings/workspace/:wid/*")
  const wid = page?.params.wid ?? settings?.params.wid
  if (wid) return mine.find((w) => w.id === wid)
  return mine.find((w) => w.id === lastWorkspaceId()) ?? mine[0]
}

function useDestinations(current: Workspace | undefined, go: (to: string) => void): Destination[] {
  const db = useDb()
  const me = useMe()
  const full = atWorkspaceLimit(db, me)
  const list: Destination[] = []
  if (current) {
    list.push(
      {
        id: "new-session",
        label: "New session",
        aliases: ["start session", "new chat"],
        keywords: ["plan", "execution", current.name],
        group: "sessions",
        shortcut: `${MOD}+Shift+O`,
        icon: <SquarePenIcon />,
        open: () => go(`/w/${current.id}/new`),
      },
      {
        id: "schedules",
        label: "Schedules",
        aliases: ["scheduled runs", "cron"],
        keywords: ["checks", "automation", current.name],
        group: "sessions",
        icon: <CalendarClockIcon />,
        open: () => go(`/w/${current.id}/schedules`),
      },
    )
  }
  for (const w of myWorkspaces(db, me)) {
    list.push({
      id: `workspace-${w.id}`,
      label: w.name,
      aliases: [w.id],
      keywords: ["workspace", w.ownerKind === "group" ? "group" : "personal"],
      group: "workspaces",
      icon: w.ownerKind === "group" ? <UsersIcon /> : <UserIcon />,
      open: () => go(`/w/${w.id}`),
    })
  }
  list.push(
    {
      id: "new-workspace",
      label: "New personal workspace",
      detail: full ? "limit reached" : undefined,
      aliases: ["create workspace"],
      group: "workspaces",
      disabled: full,
      icon: <PlusIcon />,
      open: () => {
        closePalette()
        openNewWorkspace()
      },
    },
    {
      id: "inbox",
      label: "Open inbox",
      aliases: ["inbox", "notifications", "approvals"],
      keywords: ["unread", "alerts"],
      group: "workspaces",
      icon: <InboxIcon />,
      open: () => go("/inbox"),
    },
    {
      id: "past-requests",
      label: "Past requests",
      aliases: ["approval history", "approved requests", "rejected requests"],
      keywords: ["approvals", "history", "plans", "inbox"],
      group: "workspaces",
      icon: <HistoryIcon />,
      open: () => go("/inbox/requests"),
    },
  )
  if (current) {
    const inWorkspace = { detail: current.name, group: "workspaces" } as const
    list.push(
      {
        ...inWorkspace,
        id: "files",
        label: "Browse files",
        aliases: ["files"],
        keywords: ["git", "diff", "uploads"],
        icon: <FolderIcon />,
        open: () => go(`/w/${current.id}/files`),
      },
      {
        ...inWorkspace,
        id: "instructions",
        label: "Instructions & skills",
        aliases: ["skills", "agents.md"],
        icon: <SparklesIcon />,
        open: () => go(`/w/${current.id}/instructions`),
      },
      {
        ...inWorkspace,
        id: "ssh",
        label: "Connect with SSH or SFTP",
        aliases: ["ssh", "sftp", "terminal"],
        keywords: ["code editor", "remote"],
        icon: <SquareTerminalIcon />,
        open: () => go(`/w/${current.id}/ssh`),
      },
    )
    if (showWebApps(db, current)) {
      list.push({
        ...inWorkspace,
        id: "apps",
        label: "Web apps",
        aliases: ["sites"],
        keywords: ["web hosting", "preview"],
        icon: <GlobeIcon />,
        open: () => go(`/w/${current.id}/apps`),
      })
    }
    if (showServices(db, current)) {
      list.push({
        ...inWorkspace,
        id: "services",
        label: "Services & volumes",
        aliases: ["containers", "databases"],
        keywords: ["docker", "postgres", "mysql", "redis", "cache"],
        icon: <ContainerIcon />,
        open: () => go(`/w/${current.id}/services`),
      })
    }
  }
  const settings = (items: typeof ACCOUNT, path: string, detail: string, kind: string) => {
    for (const { id, label, icon: Icon } of items) {
      const aliases = [`settings ${label}`, `${kind} ${label}`]
      list.push({ id: `settings-${path}${id}`, label, detail, aliases, group: "settings", icon: <Icon />, open: () => go(`/settings/${path}${id}`) })
    }
  }
  settings(ACCOUNT, "", "Account", "account")
  settings(MINE, "", "Personal", "personal")
  if (current) settings(workspaceNav(current), `workspace/${current.id}/`, `${current.name} settings`, "workspace")
  if (isSysAdmin(me)) settings(ADMIN, "admin/", "Admin", "admin")
  return list
}

function useSearch(url: string | null, wait: React.RefObject<number>) {
  const [answer, setAnswer] = React.useState<{ url: string; result: Result<SearchResult> } | null>(null)
  const [busy, setBusy] = React.useState(false)
  const settled = !!url && answer?.url === url
  React.useEffect(() => {
    if (!url || settled) return
    const stop = new AbortController()
    const notice = setTimeout(() => setBusy(true), wait.current + SEARCHING_NOTICE_MS)
    const request = setTimeout(async () => {
      const result = await api<SearchResult>("GET", url, undefined, stop.signal)
      if (!stop.signal.aborted) setAnswer({ url, result })
    }, wait.current)
    return () => {
      clearTimeout(notice)
      clearTimeout(request)
      stop.abort()
      setBusy(false)
    }
  }, [url, settled, wait])
  return { result: answer?.result, settled, busy, forget: () => setAnswer(null) }
}

export function CommandPalette() {
  const visit = useUi((s) => s.paletteVisit)
  React.useEffect(() => closePalette, [])
  return <Palette key={visit} />
}

function Palette() {
  const db = useDb()
  const me = useMe()
  const navigate = useNavigate()
  const current = useMemberWorkspace()
  const mode = useUi((s) => s.paletteMode)
  const [text, setText] = React.useState("")
  const [category, setCategory] = React.useState<SearchTypes>("all")
  const [chosenScope, setScope] = React.useState<SearchScope>("all")
  const [composing, setComposing] = React.useState(false)
  const [selected, setSelected] = React.useState("")
  const [target, setTarget] = React.useState<PreviewTarget | null>(null)
  const [previews, setPreviews] = React.useState(0)
  const input = React.useRef<HTMLInputElement>(null)
  const wait = React.useRef(0)
  const moved = React.useRef(false)
  const restoring = React.useRef<string | null>(null)

  const go = (to: string) => {
    closePalette()
    navigate(to)
  }
  const destinations = useDestinations(current, go)
  const within = chosenScope === "workspace" ? current : undefined
  const query = parsePaletteQuery(text)
  const blank = !query.text
  const searchable = query.length >= 2
  const url =
    mode === "open" && searchable && !composing
      ? searchUrl({
          q: query.text,
          types: category,
          ...(within ? { scope: "workspace", workspace_id: within.id } : {}),
          current_workspace_id: current?.id,
        })
      : null
  const { result, settled, busy, forget } = useSearch(url, wait)
  const found = searchable && result?.ok ? result.value : null
  const failure = searchable && settled && result && !result.ok ? result : null

  const names = new Map(myWorkspaces(db, me).map((w) => [w.id, w.name]))
  const searched = within ? new Set([within.id]) : new Set(names.keys())
  const recent =
    category === "all"
      ? db.sessions.filter((s) => s.workspaceId === current?.id).slice(0, 8)
      : category === "sessions"
        ? db.sessions.filter((s) => searched.has(s.workspaceId)).slice(0, 18)
        : []
  const typed = query.words.join(" ").toLowerCase()
  const listed = blank ? recent : searchable || category !== "sessions" || !typed ? [] : recent.filter((s) => s.title.toLowerCase().includes(typed))
  const { jumps, others } = category === "all" ? matchDestinations(destinations, query) : { jumps: [], others: [] }
  const sessions = category === "data_sources" ? [] : (found?.sessions.filter((hit) => names.has(hit.workspaceId)) ?? [])
  const documents = category === "sessions" ? [] : (found?.documents ?? [])
  const moreSessions = category === "all" && !!found?.sessionsHasMore
  const moreDocuments = category === "all" && !!found?.documentsHasMore
  const terms = [...query.words, ...(found?.matchedTerms ?? [])]
  const group = (name: Destination["group"]) => (blank && category === "all" ? destinations.filter((d) => d.group === name) : [])

  const enabled = (items: Destination[], prefix: string) => items.filter((d) => !d.disabled).map((d) => prefix + d.id)
  const pinned = enabled(jumps, "jump:")
  const values = [
    ...enabled(group("sessions"), "nav:"),
    ...listed.map((s) => `recent:${s.id}`),
    ...enabled(group("workspaces"), "nav:"),
    ...enabled(group("settings"), "nav:"),
    ...pinned,
    ...sessions.map(sessionValue),
    ...(moreSessions ? ["more:sessions"] : []),
    ...documents.map(documentValue),
    ...(moreDocuments ? ["more:documents"] : []),
    ...enabled(others, "nav:"),
  ]
  const count = values.filter((value) => !value.startsWith("more:")).length

  React.useLayoutEffect(() => {
    if (mode === "open" && restoring.current && selected !== restoring.current) setSelected(restoring.current)
  }, [mode, selected])

  React.useEffect(() => {
    if (mode !== "open") return
    const frame = requestAnimationFrame(() => {
      input.current?.focus()
      input.current?.setSelectionRange(input.current.value.length, input.current.value.length)
    })
    return () => cancelAnimationFrame(frame)
  }, [mode])

  const first = values[0] ?? ""
  const shown = values.includes(selected)
  const jumping = pinned.includes(selected)
  React.useEffect(() => {
    if (mode !== "open" || (shown && (moved.current || jumping))) return
    restoring.current = null
    setSelected(first)
  }, [mode, selected, first, shown, jumping])

  const startOver = (pause: number) => {
    wait.current = pause
    moved.current = false
    restoring.current = null
  }
  const type = (next: string) => {
    startOver(TYPING_PAUSE_MS)
    setText(next)
    if (parsePaletteQuery(next).length < 2) forget()
  }
  const pickCategory = (next: SearchTypes) => {
    startOver(0)
    setCategory(next)
    input.current?.focus()
  }
  const pickScope = (next: SearchScope) => {
    startOver(0)
    setScope(next)
    input.current?.focus()
  }
  const byHand = () => {
    moved.current = true
    restoring.current = null
  }
  const preview = (hit: SearchDocumentHit) => {
    moved.current = true
    restoring.current = documentValue(hit)
    setTarget(hit)
    setPreviews(previews + 1)
    previewFromPalette()
  }

  const recentRow = (s: Session) => (
    <CommandItem key={s.id} value={`recent:${s.id}`} onSelect={() => go(`/w/${s.workspaceId}/s/${s.id}`)}>
      <StatusIcon status={s.status} background={workingInBackground(s) > 0} />
      <span className="truncate">{s.title}</span>
      {s.isScheduled && <span className="shrink-0 text-xs tabular-nums">· {shortTime(s.created)}</span>}
      {category === "sessions" && !within && <Pill className="max-sm:hidden">{names.get(s.workspaceId)}</Pill>}
      <span data-slot="command-shortcut" className="ml-auto shrink-0 text-xs text-muted-foreground">
        {liveStatusLabel(s)}
      </span>
    </CommandItem>
  )

  return (
    <>
      <CommandDialog
        open={mode === "open"}
        onOpenChange={(next) => !next && closePalette()}
        title="Search"
        description="Search sessions, data sources, workspaces and settings"
        className="top-[10vh] max-w-[calc(100%-1.5rem)] sm:max-w-2xl"
      >
        <Command
          label="Search sessions, data sources, workspaces and settings"
          shouldFilter={false}
          vimBindings={false}
          value={selected}
          onValueChange={setSelected}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.keyCode === 229) return
            if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) byHand()
            if (e.key === "Enter" && !settled && /^(session|document):/.test(selected)) e.preventDefault()
          }}
        >
          <div className="relative">
            <CommandInput
              ref={input}
              value={text}
              onValueChange={type}
              onCompositionStart={() => setComposing(true)}
              onCompositionEnd={() => setComposing(false)}
              placeholder={within ? `Search sessions and data sources in ${within.name}…` : "Search sessions, data sources, workspaces, settings…"}
              className={cn(busy ? "pr-28" : text && "pr-8")}
            />
            <div className="pointer-events-none absolute inset-y-0 right-3 flex items-center gap-1.5 pt-1">
              <span role="status" className="text-xs text-muted-foreground">
                {busy && (
                  <span className="flex items-center gap-1">
                    <Spinner decorative className="size-3" /> Searching…
                  </span>
                )}
              </span>
              {text && (
                <button
                  type="button"
                  aria-label="Clear search"
                  onKeyDown={keepFromList}
                  onClick={() => {
                    type("")
                    input.current?.focus()
                  }}
                  className="pointer-events-auto flex size-5 items-center justify-center rounded text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <XIcon className="size-3.5" />
                </button>
              )}
            </div>
          </div>

          <div onKeyDown={keepFromList} className="flex flex-wrap items-center justify-between gap-2 border-b px-2 py-1.5">
            <div role="group" aria-label="Show" className="flex items-center gap-1">
              {CATEGORIES.map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  aria-pressed={category === id}
                  onClick={() => pickCategory(id)}
                  className={cn(
                    "rounded-md px-2 py-1 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    category === id ? "bg-foreground text-background" : "text-muted-foreground hover:bg-muted hover:text-foreground",
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
            {current && (
              <div role="group" aria-label="Where to search" className="flex min-w-0 items-center rounded-md border bg-muted/40 p-0.5">
                {(["all", "workspace"] as const).map((id) => (
                  <button
                    key={id}
                    type="button"
                    aria-pressed={chosenScope === id}
                    onClick={() => pickScope(id)}
                    className={cn(
                      "max-w-44 truncate rounded-sm px-2 py-0.5 text-xs font-medium transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                      chosenScope === id ? "bg-background text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground",
                    )}
                  >
                    {id === "all" ? "Everywhere" : `In ${current.name}`}
                  </button>
                ))}
              </div>
            )}
          </div>

          <CommandList
            label="Search results"
            className="max-h-[min(58vh,28rem)]"
            onPointerMove={(e) => e.target instanceof Element && e.target.closest("[cmdk-item]") && byHand()}
          >
            {blank && category === "all" && current && (
              <CommandGroup heading={`Sessions in ${current.name}`}>
                {group("sessions").map((d) => (
                  <DestinationRow key={d.id} item={d} />
                ))}
                {listed.map(recentRow)}
              </CommandGroup>
            )}
            {blank && category === "all" && (
              <>
                <CommandGroup heading="Workspaces">
                  {group("workspaces").map((d) => (
                    <DestinationRow key={d.id} item={d} />
                  ))}
                </CommandGroup>
                <CommandGroup heading="Settings">
                  {group("settings").map((d) => (
                    <DestinationRow key={d.id} item={d} />
                  ))}
                </CommandGroup>
              </>
            )}
            {category === "sessions" && listed.length > 0 && (
              <CommandGroup heading={within ? `Recent sessions in ${within.name}` : "Recent sessions"}>{listed.map(recentRow)}</CommandGroup>
            )}
            {blank && category === "sessions" && !listed.length && <Hint title="No sessions yet" />}
            {blank && category === "data_sources" && (
              <Hint icon={<DatabaseIcon />} title="Type at least 2 characters to search data sources">
                {within && !within.enabledDataSourceIds.length
                  ? `No data sources are turned on in ${within.name}. Switch to Everywhere to search all the ones you can read.`
                  : 'Finds documents by meaning and by keyword. Try "exact phrase" or -exclude.'}
              </Hint>
            )}
            {!blank && !searchable && (
              <p className="px-4 py-4 text-center text-xs text-muted-foreground">
                {!query.words.length && query.excludes.length
                  ? "Add a search term next to the -excluded one to see results."
                  : `Type at least 2 characters to search ${category === "data_sources" ? "data sources" : category === "sessions" ? "session history" : "session history and data sources"}`}
              </p>
            )}

            {jumps.length > 0 && (
              <CommandGroup heading="Jump to">
                {jumps.map((d) => (
                  <DestinationRow key={d.id} item={d} prefix="jump:" terms={query.words} />
                ))}
              </CommandGroup>
            )}
            {sessions.length > 0 && (
              <CommandGroup heading="Sessions" className={cn(busy && "opacity-60")}>
                {sessions.map((hit) => (
                  <SessionRow
                    key={hit.sessionId}
                    hit={hit}
                    live={db.sessions.find((s) => s.id === hit.sessionId)}
                    showWorkspace={!within}
                    terms={terms}
                    onSelect={() => go(`/w/${hit.workspaceId}/s/${hit.sessionId}`)}
                  />
                ))}
                {moreSessions && <MoreRow value="more:sessions" label="Show more sessions" onSelect={() => pickCategory("sessions")} />}
              </CommandGroup>
            )}
            {documents.length > 0 && (
              <CommandGroup heading="Data sources" className={cn(busy && "opacity-60")}>
                {documents.map((hit) => (
                  <DocumentRow key={documentValue(hit)} hit={hit} terms={terms} onSelect={() => preview(hit)} />
                ))}
                {moreDocuments && <MoreRow value="more:documents" label="Show more data sources" onSelect={() => pickCategory("data_sources")} />}
              </CommandGroup>
            )}
            {((category === "sessions" && found?.sessionsHasMore) || (category === "data_sources" && found?.documentsHasMore)) && settled && (
              <p className="px-3 py-2 text-center text-xs text-muted-foreground">Showing top 20 results — refine your query</p>
            )}
            {others.length > 0 && (
              <CommandGroup heading="Navigation & Settings">
                {others.map((d) => (
                  <DestinationRow key={d.id} item={d} />
                ))}
              </CommandGroup>
            )}
            {found && settled && !values.length && (
              <Hint icon={<SearchIcon />} title="No matching results">
                {within
                  ? `Nothing matched in ${within.name}. Try fewer words or switch to Everywhere.`
                  : "Try different words, remove quotes or exclusions, or pick another filter above."}
              </Hint>
            )}
          </CommandList>
          <AnnounceSelection input={input} />
          <p role="status" className="sr-only">
            {found && settled ? (count ? plural(count, "result") : "No matching results") : ""}
          </p>

          {failure && (
            <div role="alert" onKeyDown={keepFromList} className="flex items-center justify-between gap-3 border-t px-3 py-2 text-xs">
              <span>{failure.error}</span>
              <Button
                variant="outline"
                size="xs"
                onClick={() => {
                  startOver(0)
                  forget()
                  input.current?.focus()
                }}
              >
                Try again
              </Button>
            </div>
          )}
          {found && settled && (found.degradedReason || found.scanCapped) && (
            <div role="status" className="space-y-0.5 border-t bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground">
              {found.degradedReason && <p>{DEGRADED[found.degradedReason]}</p>}
              {found.scanCapped && <p>Semantic search checked the newest documents; keyword search covered everything.</p>}
            </div>
          )}
          <div className="flex items-center justify-between gap-2 border-t px-3 py-1.5 text-[0.6875rem] text-muted-foreground max-sm:hidden">
            <div className="flex items-center gap-3">
              <span className="flex items-center gap-1">
                <KbdGroup>
                  <Kbd>↑</Kbd>
                  <Kbd>↓</Kbd>
                </KbdGroup>
                Navigate
              </span>
              <span className="flex items-center gap-1">
                <Kbd>↵</Kbd> Open
              </span>
              <span className="flex items-center gap-1">
                <Kbd>Esc</Kbd> Close
              </span>
            </div>
            <span>Supports &ldquo;exact phrase&rdquo;, OR, -exclude</span>
          </div>
        </Command>
      </CommandDialog>
      <DocumentPreview key={previews} open={mode === "preview"} target={target} currentWorkspaceId={current?.id} onBack={openPalette} onClose={closePalette} />
    </>
  )
}

function AnnounceSelection({ input }: { input: React.RefObject<HTMLInputElement | null> }) {
  useCommandState((state) => `${state.value} ${state.selectedItemId}`)
  React.useEffect(() => {
    const row = input.current?.closest("[cmdk-root]")?.querySelector('[cmdk-item][aria-selected="true"]')
    if (row) input.current?.setAttribute("aria-activedescendant", row.id)
    else input.current?.removeAttribute("aria-activedescendant")
  })
  return null
}

const sessionValue = (hit: SearchSessionHit) => `session:${hit.sessionId}`
const documentValue = (hit: SearchDocumentHit) => `document:${hit.dataSourceId}:${encodeURIComponent(hit.docId)}`

function keepFromList(e: React.KeyboardEvent) {
  if (["Enter", "ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) e.stopPropagation()
}

function Hint({ icon, title, children }: { icon?: React.ReactNode; title: string; children?: React.ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-1.5 px-6 py-10 text-center text-muted-foreground [&_svg]:size-5">
      {icon}
      <p className="text-sm">{title}</p>
      {children && <p className="max-w-sm text-xs">{children}</p>}
    </div>
  )
}

function Highlight({ text, terms }: { text: string; terms: string[] }) {
  return highlightParts(text, terms).map((part, i) =>
    part.marked ? (
      <mark key={i} className="rounded-xs bg-amber-500/20 text-foreground dark:bg-amber-400/25">
        {part.text}
      </mark>
    ) : (
      part.text
    ),
  )
}

function DestinationRow({ item, prefix = "nav:", terms = [] }: { item: Destination; prefix?: string; terms?: string[] }) {
  return (
    <CommandItem value={prefix + item.id} disabled={item.disabled} onSelect={item.open}>
      {item.icon}
      <span className="truncate">
        <Highlight text={item.label} terms={terms} />
      </span>
      {item.detail && <span className="truncate text-muted-foreground">· {item.detail}</span>}
      <span data-slot="command-shortcut" className="ml-auto shrink-0 text-xs text-muted-foreground">
        {item.shortcut}
      </span>
    </CommandItem>
  )
}

function MoreRow({ value, label, onSelect }: { value: string; label: string; onSelect: () => void }) {
  return (
    <CommandItem value={value} onSelect={onSelect} className="text-xs font-medium text-muted-foreground">
      <ArrowRightIcon />
      {label}
    </CommandItem>
  )
}

const SEMANTIC = (
  <span title="Matched by meaning rather than exact words" className="shrink-0">
    <Pill tone="violet">Semantic</Pill>
  </span>
)

function SessionRow({
  hit,
  live,
  showWorkspace,
  terms,
  onSelect,
}: {
  hit: SearchSessionHit
  live: Session | undefined
  showWorkspace: boolean
  terms: string[]
  onSelect: () => void
}) {
  const s = live ?? { status: hit.status, isScheduled: hit.isScheduled, activeSubagents: hit.activeBackgroundCount }
  const semantic = hit.matchSource === "semantic"
  const marks = semantic ? [] : terms
  return (
    <CommandItem value={sessionValue(hit)} onSelect={onSelect} className="items-start py-2">
      <span className="mt-0.5">
        <StatusIcon status={s.status} background={workingInBackground(s) > 0} />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex items-center gap-1.5">
          <span className="min-w-0 flex-1 truncate font-medium">
            <Highlight text={hit.title} terms={marks} />
          </span>
          {semantic && SEMANTIC}
          <span data-slot="command-shortcut" className="shrink-0 text-xs text-muted-foreground">
            {liveStatusLabel(s)}
          </span>
        </div>
        {(showWorkspace || hit.isScheduled) && (
          <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
            {showWorkspace && <Pill className="min-w-0 shrink truncate">{hit.workspaceName}</Pill>}
            {hit.isScheduled && (
              <span className="inline-flex items-center gap-1">
                <CalendarClockIcon className="size-3" aria-hidden /> Scheduled
              </span>
            )}
          </div>
        )}
        {hit.snippet && (
          <p className="truncate text-xs text-muted-foreground">
            <Highlight text={hit.snippet} terms={marks} />
          </p>
        )}
      </div>
    </CommandItem>
  )
}

function DocumentRow({ hit, terms, onSelect }: { hit: SearchDocumentHit; terms: string[]; onSelect: () => void }) {
  const { hitStartLine: start, hitEndLine: end } = hit
  const semantic = hit.matchSource === "semantic"
  const marks = semantic ? [] : terms
  return (
    <CommandItem value={documentValue(hit)} onSelect={onSelect} className="items-start py-2">
      <span className="mt-0.5 text-muted-foreground">
        <SourceKindIcon kind={hit.dataSourceKind} />
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex items-center gap-1.5">
          <span className="min-w-0 flex-1 truncate font-medium">
            <Highlight text={hit.title || hit.docId} terms={marks} />
          </span>
          {semantic && SEMANTIC}
          <span data-slot="command-shortcut" className="shrink-0 text-xs text-muted-foreground tabular-nums">
            {hit.ts && relTime(hit.ts)}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
          <Pill className="min-w-0 shrink truncate">{hit.dataSourceName}</Pill>
          {hit.confidentiality === "PRIVATE" && (
            <Pill tone="rose" icon={<LockIcon className="size-3" />}>
              Private
            </Pill>
          )}
          {start !== null && <Pill className="font-mono">{end !== null && end > start ? `L${start}–${end}` : `L${start}`}</Pill>}
          {hit.attachmentCount > 0 && (
            <span className="inline-flex items-center gap-0.5 tabular-nums">
              <PaperclipIcon className="size-3" aria-hidden />
              {hit.attachmentCount}
              <span className="sr-only">{hit.attachmentCount === 1 ? "attachment" : "attachments"}</span>
            </span>
          )}
          {hit.author && <span className="min-w-0 truncate">{hit.author}</span>}
        </div>
        {hit.snippet && (
          <p className="line-clamp-2 text-xs leading-snug [overflow-wrap:anywhere] text-muted-foreground">
            <Highlight text={hit.snippet} terms={marks} />
          </p>
        )}
      </div>
    </CommandItem>
  )
}
