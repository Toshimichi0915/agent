import { cn } from "cn"
import {
  CalendarClockIcon,
  CheckIcon,
  ChevronsUpDownIcon,
  FolderIcon,
  GlobeIcon,
  InboxIcon,
  KeyboardIcon,
  LayoutDashboardIcon,
  LogOutIcon,
  MonitorIcon,
  MoonIcon,
  PlusIcon,
  SearchIcon,
  SettingsIcon,
  ShieldIcon,
  SparklesIcon,
  SquarePenIcon,
  SquareTerminalIcon,
  SunIcon,
  TriangleAlertIcon,
  UserIcon,
  UsersIcon,
} from "lucide-react"
import * as React from "react"
import { Link, Outlet, useLocation, useMatch, useNavigate } from "react-router"

import { DialogForm, FieldBlock, FormDialog } from "@/components/editors"
import { StatusIcon } from "@/components/sessions"
import { toastResult } from "@/components/shared"
import { Avatar, AvatarFallback } from "@/components/ui/avatar"
import { Command, CommandDialog, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { Kbd, KbdGroup } from "@/components/ui/kbd"
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupContent,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarInset,
  SidebarMenu,
  SidebarMenuBadge,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarRail,
  SidebarTrigger,
  useSidebar,
} from "@/components/ui/sidebar"
import { Spinner } from "@/components/ui/spinner"
import { touchOnly } from "@/hooks/use-mobile"
import { createWorkspace, logout } from "@/lib/actions"
import { useFocusNet } from "@/lib/focus"
import { dayBucket, fullTime, initials, shortTime } from "@/lib/format"
import { atWorkspaceLimit, isSysAdmin, myWorkspaces, ownerLabel, personalWorkspaces } from "@/lib/perms"
import { liveStatusLabel, workingInBackground } from "@/lib/sessions"
import { useDb, useMe, useStore } from "@/lib/store"
import { useTheme } from "@/lib/theme"
import { toast } from "@/lib/toast"
import type { Session, Workspace } from "@/lib/types"
import { lastWorkspaceId, MOD, openNewWorkspace, openPalette, openShortcuts, rememberWorkspace, useUi } from "@/lib/ui"
import { showWebApps } from "@/lib/web"
import { ACCOUNT, ADMIN, MINE, workspaceNav } from "@/pages/settings/nav"

function useCurrentWorkspace(): Workspace | undefined {
  const db = useDb()
  const me = useMe()
  const a = useMatch("/w/:wid/*")
  const b = useMatch("/settings/workspace/:wid/*")
  const wid = a?.params.wid ?? b?.params.wid
  const mine = myWorkspaces(db, me)
  const fromUrl = db.workspaces.find((w) => w.id === wid)
  const member = !!fromUrl && mine.some((w) => w.id === fromUrl.id)
  React.useEffect(() => {
    if (fromUrl && member) rememberWorkspace(fromUrl.id)
  }, [fromUrl, member])
  if (fromUrl && (member || (!!b && isSysAdmin(me)))) return fromUrl
  return mine.find((w) => w.id === lastWorkspaceId()) ?? mine[0]
}

export function useLogout() {
  const navigate = useNavigate()
  return async () => {
    if (toastResult(await logout())) navigate("/login")
  }
}

export function Logo({ className }: { className?: string }) {
  return (
    <span className={cn("flex size-7 shrink-0 items-center justify-center rounded-lg bg-brand text-brand-foreground", className)} aria-hidden>
      <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 21V11m0 0c0-4 2.500-6.500 7-7 .300 4.600-2.300 7-7 7Zm0 3c0-3-2-5-6-5.500-.200 3.800 1.800 5.500 6 5.500Z" />
      </svg>
    </span>
  )
}

export function TopBar({ children, actions, border }: { children?: React.ReactNode; actions?: React.ReactNode; border?: boolean }) {
  return (
    <header className={cn("flex h-12 shrink-0 items-center gap-2 px-3", border && "border-b")}>
      <SidebarTrigger aria-label="Toggle sidebar" />
      <div className="flex min-w-0 flex-1 items-center gap-2">{children}</div>
      {actions && <div className="flex shrink-0 items-center gap-1">{actions}</div>}
    </header>
  )
}

function WorkspaceSwitcher({ current }: { current: Workspace | undefined }) {
  const db = useDb()
  const me = useMe()
  const navigate = useNavigate()
  const { isMobile } = useSidebar()
  const mine = myWorkspaces(db, me)
  const personal = mine.filter((w) => w.ownerKind === "user")
  const group = mine.filter((w) => w.ownerKind === "group")
  const item = (w: Workspace) => (
    <DropdownMenuItem key={w.id} onSelect={() => navigate(`/w/${w.id}`)} className="gap-2">
      <span className="flex size-6 shrink-0 items-center justify-center rounded-md border bg-background text-muted-foreground">
        {w.ownerKind === "group" ? <UsersIcon className="size-3.5" /> : <UserIcon className="size-3.5" />}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate">{w.name}</span>
      </span>
      {w.configInvalid && <TriangleAlertIcon className="size-3.5 text-amber-600" aria-label="Needs setup" />}
      {w.id === current?.id && <CheckIcon className="size-4" aria-label="Current workspace" />}
    </DropdownMenuItem>
  )
  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <SidebarMenuButton size="lg" tooltip={current ? `Workspace: ${current.name}` : "Choose workspace"} className="data-[state=open]:bg-sidebar-accent">
              <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border bg-background text-muted-foreground">
                {current?.ownerKind === "group" ? <UsersIcon className="size-4" /> : <UserIcon className="size-4" />}
              </span>
              <span className="grid min-w-0 flex-1 text-left leading-tight">
                <span className="truncate text-sm font-medium">{current?.name ?? "No workspace"}</span>
                <span className="truncate text-xs text-muted-foreground">
                  {current ? (current.ownerKind === "group" ? `Group · ${ownerLabel(db, current)}` : "Personal workspace") : "Create one to begin"}
                </span>
              </span>
              <ChevronsUpDownIcon className="ml-auto text-muted-foreground" />
            </SidebarMenuButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" side={isMobile ? "bottom" : "right"} sideOffset={4} className="w-72">
            {group.length > 0 && (
              <DropdownMenuGroup>
                <DropdownMenuLabel className="text-xs text-muted-foreground">Group workspaces</DropdownMenuLabel>
                {group.map(item)}
              </DropdownMenuGroup>
            )}
            {personal.length > 0 && (
              <DropdownMenuGroup>
                <DropdownMenuLabel className="text-xs text-muted-foreground">Personal workspaces</DropdownMenuLabel>
                {personal.map(item)}
              </DropdownMenuGroup>
            )}
            {mine.length > 0 && <DropdownMenuSeparator />}
            <DropdownMenuItem disabled={atWorkspaceLimit(db, me)} onSelect={() => openNewWorkspace()}>
              <PlusIcon /> New personal workspace
              {atWorkspaceLimit(db, me) && <span className="ml-auto text-xs">Limit reached</span>}
            </DropdownMenuItem>
            {current && (
              <DropdownMenuItem onSelect={() => navigate(`/settings/workspace/${current.id}/general`)}>
                <SettingsIcon /> Workspace settings
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem>
    </SidebarMenu>
  )
}

function UserMenu() {
  const me = useMe()
  const navigate = useNavigate()
  const signOut = useLogout()
  const { theme, setTheme } = useTheme()
  const { isMobile } = useSidebar()
  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <SidebarMenuButton size="lg" tooltip={`Account: ${me.username}`} className="data-[state=open]:bg-sidebar-accent">
              <Avatar className="size-8 rounded-lg">
                <AvatarFallback className="rounded-lg bg-brand/15 text-xs font-medium text-foreground">{initials(me.username)}</AvatarFallback>
              </Avatar>
              <span className="grid min-w-0 flex-1 text-left leading-tight">
                <span className="truncate text-sm font-medium">{me.username}</span>
                <span className="truncate text-xs text-muted-foreground">{isSysAdmin(me) ? "System Admin" : "Member"}</span>
              </span>
              <ChevronsUpDownIcon className="ml-auto text-muted-foreground" />
            </SidebarMenuButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" side={isMobile ? "top" : "right"} sideOffset={4} className="w-64">
            <DropdownMenuItem onSelect={() => navigate("/settings/profile")}>
              <SettingsIcon /> Settings
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => navigate("/settings/instructions")}>
              <SparklesIcon /> Personal instructions & skills
            </DropdownMenuItem>
            {isSysAdmin(me) && (
              <DropdownMenuItem onSelect={() => navigate("/settings/admin/users")}>
                <ShieldIcon /> Admin panel
              </DropdownMenuItem>
            )}
            <DropdownMenuSub>
              <DropdownMenuSubTrigger>{theme === "dark" ? <MoonIcon /> : theme === "light" ? <SunIcon /> : <MonitorIcon />} Theme</DropdownMenuSubTrigger>
              <DropdownMenuSubContent>
                <DropdownMenuRadioGroup value={theme} onValueChange={setTheme}>
                  <DropdownMenuRadioItem value="system">System</DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="light">Light</DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="dark">Dark</DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
              </DropdownMenuSubContent>
            </DropdownMenuSub>
            <DropdownMenuItem onSelect={() => openShortcuts()}>
              <KeyboardIcon /> Keyboard shortcuts
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => void signOut()}>
              <LogOutIcon /> Sign out
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </SidebarMenuItem>
    </SidebarMenu>
  )
}

const SESSIONS_SHOWN = 30

export function workspaceSessions(sessions: Session[], workspace: Workspace | undefined): Session[] {
  return sessions.filter((s) => s.workspaceId === workspace?.id).sort((a, b) => b.created.localeCompare(a.created))
}

function SessionList({ workspace }: { workspace: Workspace }) {
  const db = useDb()
  const location = useLocation()
  const [all, setAll] = React.useState(false)
  const nav = React.useRef<HTMLElement>(null)
  React.useEffect(() => {
    if (all) nav.current?.querySelectorAll("a")[SESSIONS_SHOWN]?.focus()
  }, [all])
  const sessions = workspaceSessions(db.sessions, workspace)
  const shown = all ? sessions : sessions.slice(0, SESSIONS_SHOWN)
  const groups = new Map<string, Session[]>()
  for (const s of shown) groups.set(dayBucket(s.created), [...(groups.get(dayBucket(s.created)) ?? []), s])
  if (!sessions.length) {
    return (
      <SidebarGroup className="group-data-[collapsible=icon]:hidden">
        <SidebarGroupLabel>Sessions</SidebarGroupLabel>
        <p className="px-2 text-xs text-muted-foreground">No sessions yet. Start one with “New session”.</p>
      </SidebarGroup>
    )
  }
  return (
    <nav ref={nav} aria-label={`Sessions in ${workspace.name}`} className="group-data-[collapsible=icon]:hidden">
      {[...groups].map(([bucket, list]) => (
        <SidebarGroup key={bucket} className="py-1">
          <SidebarGroupLabel>{bucket}</SidebarGroupLabel>
          <SidebarGroupContent>
            <SidebarMenu>
              {list.map((s) => {
                const to = `/w/${s.workspaceId}/s/${s.id}`
                return (
                  <SidebarMenuItem key={s.id}>
                    <SidebarMenuButton asChild isActive={location.pathname === to}>
                      <Link to={to}>
                        <StatusIcon status={s.status} background={workingInBackground(s) > 0} />
                        <span className="sr-only">{liveStatusLabel(s)}: </span>
                        {s.isScheduled && <CalendarClockIcon className="!size-3.5 text-muted-foreground" aria-label="Scheduled run" />}
                        <span className="truncate">{s.title}</span>
                        {s.isScheduled && (
                          <span className="shrink-0 text-xs tabular-nums" title={fullTime(s.created)}>
                            · {shortTime(s.created)}
                          </span>
                        )}
                      </Link>
                    </SidebarMenuButton>
                  </SidebarMenuItem>
                )
              })}
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
      ))}
      {sessions.length > shown.length && (
        <SidebarGroup className="py-1">
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton onClick={() => setAll(true)} className="text-muted-foreground">
                <span>Show {sessions.length - shown.length} older</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarGroup>
      )}
    </nav>
  )
}

function AppSidebar({ current }: { current: Workspace | undefined }) {
  const location = useLocation()
  const db = useDb()
  const unread = db.notifications.filter((n) => !n.read).length
  const { setOpenMobile } = useSidebar()
  React.useEffect(() => setOpenMobile(false), [location, setOpenMobile])
  const overview = current ? `/w/${current.id}` : "/"
  const settings = current ? `/settings/workspace/${current.id}` : "/settings"
  return (
    <Sidebar collapsible="icon">
      <SidebarHeader>
        <div className="flex h-8 items-center gap-2 px-1 group-data-[collapsible=icon]:justify-center group-data-[collapsible=icon]:px-0">
          <Link
            to="/"
            className="flex items-center gap-2 rounded-md outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring"
            aria-label="hortus home"
          >
            <Logo />
            <span className="text-[0.9375rem] font-semibold tracking-tight group-data-[collapsible=icon]:hidden">hortus</span>
          </Link>
        </div>
        <WorkspaceSwitcher current={current} />
      </SidebarHeader>
      <SidebarContent>
        <SidebarGroup>
          <SidebarGroupContent>
            <SidebarMenu>
              {current && (
                <SidebarMenuItem>
                  <SidebarMenuButton asChild tooltip={`New session (${MOD}+Shift+O)`} isActive={location.pathname === `${overview}/new`}>
                    <Link to={`${overview}/new`}>
                      <SquarePenIcon />
                      <span>New session</span>
                    </Link>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              )}
              {current && (
                <SidebarMenuItem>
                  <SidebarMenuButton asChild tooltip="Overview" isActive={location.pathname === overview}>
                    <Link to={overview}>
                      <LayoutDashboardIcon />
                      <span>Overview</span>
                    </Link>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              )}
              <SidebarMenuItem>
                <SidebarMenuButton tooltip={`Search (${MOD}+K)`} onClick={() => openPalette()}>
                  <SearchIcon />
                  <span>Search</span>
                  <KbdGroup className="ml-auto group-data-[collapsible=icon]:hidden max-md:hidden">
                    <Kbd>{MOD}</Kbd>
                    <Kbd>K</Kbd>
                  </KbdGroup>
                </SidebarMenuButton>
              </SidebarMenuItem>
              {current && (
                <SidebarMenuItem>
                  <SidebarMenuButton asChild tooltip="Files" isActive={location.pathname.startsWith(`${overview}/files`)}>
                    <Link to={`${overview}/files`}>
                      <FolderIcon />
                      <span>Files</span>
                    </Link>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              )}
              {current && (
                <SidebarMenuItem>
                  <SidebarMenuButton asChild tooltip="Instructions & skills" isActive={location.pathname === `${overview}/instructions`}>
                    <Link to={`${overview}/instructions`}>
                      <SparklesIcon />
                      <span>Instructions & skills</span>
                    </Link>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              )}
              {current && (
                <SidebarMenuItem>
                  <SidebarMenuButton asChild tooltip="SSH & SFTP" isActive={location.pathname === `${overview}/ssh`}>
                    <Link to={`${overview}/ssh`}>
                      <SquareTerminalIcon />
                      <span>SSH & SFTP</span>
                    </Link>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              )}
              {current && showWebApps(db, current) && (
                <SidebarMenuItem>
                  <SidebarMenuButton asChild tooltip="Web apps" isActive={location.pathname === `${overview}/apps`}>
                    <Link to={`${overview}/apps`}>
                      <GlobeIcon />
                      <span>Web apps</span>
                    </Link>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              )}
              {current && (
                <SidebarMenuItem>
                  <SidebarMenuButton asChild tooltip="Schedules" isActive={location.pathname === `${overview}/schedules`}>
                    <Link to={`${overview}/schedules`}>
                      <CalendarClockIcon />
                      <span>Schedules</span>
                    </Link>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              )}
              {current && (
                <SidebarMenuItem>
                  <SidebarMenuButton asChild tooltip="Workspace settings" isActive={location.pathname.startsWith(`${settings}/`)}>
                    <Link to={`${settings}/general`}>
                      <SettingsIcon />
                      <span>Workspace settings</span>
                    </Link>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              )}
              <SidebarMenuItem>
                <SidebarMenuButton asChild tooltip={unread ? `Inbox (${unread} unread)` : "Inbox"} isActive={location.pathname === "/inbox"}>
                  <Link to="/inbox">
                    <InboxIcon />
                    <span>Inbox</span>
                    {unread > 0 && <span className="sr-only">{unread} unread</span>}
                  </Link>
                </SidebarMenuButton>
                {unread > 0 && (
                  <>
                    <SidebarMenuBadge
                      aria-hidden
                      className="rounded-full bg-brand px-1.5 text-[0.6875rem] text-brand-foreground peer-hover/menu-button:text-brand-foreground peer-data-active/menu-button:text-brand-foreground"
                    >
                      {unread}
                    </SidebarMenuBadge>
                    <span
                      aria-hidden
                      className="pointer-events-none absolute top-1 right-1 hidden size-2 rounded-full bg-brand group-data-[collapsible=icon]:block"
                    />
                  </>
                )}
              </SidebarMenuItem>
            </SidebarMenu>
          </SidebarGroupContent>
        </SidebarGroup>
        {current && <SessionList key={current.id} workspace={current} />}
      </SidebarContent>
      <SidebarFooter>
        <UserMenu />
      </SidebarFooter>
      <SidebarRail />
    </Sidebar>
  )
}

function CommandPalette({ current }: { current: Workspace | undefined }) {
  const db = useDb()
  const me = useMe()
  const navigate = useNavigate()
  const open = useUi((s) => s.paletteOpen)
  const go = (to: string) => {
    openPalette(false)
    navigate(to)
  }
  return (
    <CommandDialog open={open} onOpenChange={openPalette} title="Search" description="Search sessions, workspaces and settings">
      <Command>
        <CommandInput placeholder="Search sessions, workspaces, settings…" />
        <CommandList>
          <CommandEmpty>No results.</CommandEmpty>
          {current && (
            <CommandGroup heading={`Sessions in ${current.name}`}>
              <CommandItem value="new session start" onSelect={() => go(`/w/${current.id}/new`)}>
                <SquarePenIcon /> New session
              </CommandItem>
              <CommandItem value="schedules scheduled runs" onSelect={() => go(`/w/${current.id}/schedules`)}>
                <CalendarClockIcon /> Schedules
              </CommandItem>
              {workspaceSessions(db.sessions, current).map((s) => (
                <CommandItem key={s.id} value={`session ${s.title} ${s.id}`} onSelect={() => go(`/w/${s.workspaceId}/s/${s.id}`)}>
                  <StatusIcon status={s.status} background={workingInBackground(s) > 0} />
                  <span className="truncate">{s.title}</span>
                  {s.isScheduled && <span className="shrink-0 text-xs tabular-nums">· {shortTime(s.created)}</span>}
                  <span className="ml-auto shrink-0 text-xs text-muted-foreground">{liveStatusLabel(s)}</span>
                </CommandItem>
              ))}
            </CommandGroup>
          )}
          <CommandGroup heading="Workspaces">
            {myWorkspaces(db, me).map((w) => (
              <CommandItem key={w.id} value={`workspace ${w.name} ${w.id}`} onSelect={() => go(`/w/${w.id}`)}>
                {w.ownerKind === "group" ? <UsersIcon /> : <UserIcon />} {w.name}
              </CommandItem>
            ))}
            <CommandItem
              disabled={atWorkspaceLimit(db, me)}
              onSelect={() => {
                openPalette(false)
                openNewWorkspace()
              }}
            >
              <PlusIcon /> New personal workspace
              {atWorkspaceLimit(db, me) && <span className="text-xs">· limit reached</span>}
            </CommandItem>
            <CommandItem value="open inbox notifications" onSelect={() => go("/inbox")}>
              <InboxIcon /> Open inbox
            </CommandItem>
            {current && (
              <CommandItem value={`browse files ${current.name}`} onSelect={() => go(`/w/${current.id}/files`)}>
                <FolderIcon /> Browse files <span className="text-muted-foreground">· {current.name}</span>
              </CommandItem>
            )}
            {current && (
              <CommandItem value={`instructions skills agents.md ${current.name}`} onSelect={() => go(`/w/${current.id}/instructions`)}>
                <SparklesIcon /> Instructions & skills <span className="text-muted-foreground">· {current.name}</span>
              </CommandItem>
            )}
            {current && (
              <CommandItem value={`connect ssh sftp terminal code editor ${current.name}`} onSelect={() => go(`/w/${current.id}/ssh`)}>
                <SquareTerminalIcon /> Connect with SSH or SFTP <span className="text-muted-foreground">· {current.name}</span>
              </CommandItem>
            )}
            {current && showWebApps(db, current) && (
              <CommandItem value={`web apps hosting sites ${current.name}`} onSelect={() => go(`/w/${current.id}/apps`)}>
                <GlobeIcon /> Web apps <span className="text-muted-foreground">· {current.name}</span>
              </CommandItem>
            )}
          </CommandGroup>
          <CommandGroup heading="Settings">
            {[...ACCOUNT, ...MINE].map((i) => (
              <CommandItem key={`a-${i.id}`} value={`settings ${i.label}`} onSelect={() => go(`/settings/${i.id}`)}>
                <i.icon /> {i.label}
              </CommandItem>
            ))}
            {current &&
              workspaceNav(current).map((i) => (
                <CommandItem
                  key={`w-${i.id}`}
                  value={`settings workspace ${current.name} ${i.label}`}
                  onSelect={() => go(`/settings/workspace/${current.id}/${i.id}`)}
                >
                  <i.icon /> {i.label} <span className="text-muted-foreground">· {current.name}</span>
                </CommandItem>
              ))}
            {isSysAdmin(me) &&
              ADMIN.map((i) => (
                <CommandItem key={`s-${i.id}`} value={`settings admin ${i.label}`} onSelect={() => go(`/settings/admin/${i.id}`)}>
                  <i.icon /> {i.label} <span className="text-muted-foreground">· Admin</span>
                </CommandItem>
              ))}
          </CommandGroup>
        </CommandList>
      </Command>
    </CommandDialog>
  )
}

function ShortcutsDialog() {
  const open = useUi((s) => s.shortcutsOpen)
  const phone = touchOnly()
  const rows: [string, string[]][] = [
    ["Search sessions, workspaces and settings", [MOD, "K"]],
    ["New session", [MOD, "Shift", "O"]],
    ...(phone ? [] : [["Send message", ["Enter"]] satisfies [string, string[]]]),
    ["New line in a message", phone ? ["Enter"] : ["Shift", "Enter"]],
    ["Stop the agent (while typing)", ["Esc"]],
    ["Choose a skill (at the start of a message)", ["/"]],
    ["Toggle sidebar", [MOD, "B"]],
    ["Show keyboard shortcuts", [MOD, "/"]],
  ]
  return (
    <Dialog open={open} onOpenChange={openShortcuts}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Keyboard shortcuts</DialogTitle>
          <DialogDescription className="sr-only">List of keyboard shortcuts available in the Console.</DialogDescription>
        </DialogHeader>
        <dl className="divide-y text-sm">
          {rows.map(([label, keys]) => (
            <div key={label} className="flex items-center justify-between py-2">
              <dt>{label}</dt>
              <dd>
                <KbdGroup>
                  {keys.map((k) => (
                    <Kbd key={k}>{k}</Kbd>
                  ))}
                </KbdGroup>
              </dd>
            </div>
          ))}
        </dl>
      </DialogContent>
    </Dialog>
  )
}

function NewWorkspaceForm() {
  const db = useDb()
  const me = useMe()
  const navigate = useNavigate()
  const [name, setName] = React.useState("")
  const count = personalWorkspaces(db, me).length
  return (
    <DialogForm
      title="New personal workspace"
      description={`A workspace is an isolated folder with its own files, cache, uploads and session history. Use separate workspaces for work that should not share secrets. You have ${count}${isSysAdmin(me) ? "" : ` of ${db.limits.maxPersonalWorkspacesPerUser}`}.`}
      submitLabel="Create workspace"
      canSubmit={!!name.trim()}
      save={() => createWorkspace({ name, ownerKind: "user", ownerId: me.id })}
      onSaved={(id) => {
        openNewWorkspace(false)
        toast.success(`Workspace “${name.trim()}” created`)
        navigate(`/w/${id}`)
      }}
      onCancel={() => openNewWorkspace(false)}
    >
      <FieldBlock label="Name" htmlFor="new-ws-name">
        <Input id="new-ws-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="side-project" autoFocus />
      </FieldBlock>
    </DialogForm>
  )
}

export function AppShell() {
  const current = useCurrentWorkspace()
  const navigate = useNavigate()
  const newSession = current ? `/w/${current.id}/new` : null
  const offline = useStore((s) => s.offline)
  const newWorkspaceOpen = useUi((s) => s.newWorkspaceOpen)
  useFocusNet()

  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey
      if (mod && e.key.toLowerCase() === "k") {
        e.preventDefault()
        openPalette(!useUi.getState().paletteOpen)
      } else if (mod && e.key === "/") {
        e.preventDefault()
        openShortcuts(true)
      } else if (mod && e.shiftKey && e.key.toLowerCase() === "o" && newSession) {
        e.preventDefault()
        navigate(newSession)
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [navigate, newSession])

  React.useEffect(() => {
    const keepTab = (e: DragEvent) => {
      if (!e.dataTransfer?.types.includes("Files")) return
      if (!e.defaultPrevented) e.dataTransfer.dropEffect = "none"
      e.preventDefault()
    }
    window.addEventListener("dragover", keepTab)
    window.addEventListener("drop", keepTab)
    return () => {
      window.removeEventListener("dragover", keepTab)
      window.removeEventListener("drop", keepTab)
    }
  }, [])

  return (
    <SidebarProvider className="h-svh min-h-0">
      <a href="#main" className="skip-link">
        Skip to content
      </a>
      <AppSidebar current={current} />
      <SidebarInset id="main" tabIndex={-1} className="h-svh min-w-0 overflow-hidden outline-none">
        <Outlet />
      </SidebarInset>
      <div role="status" className="pointer-events-none fixed inset-x-0 bottom-4 z-50 flex justify-center">
        {offline && (
          <span className="flex items-center gap-2 rounded-full border bg-popover px-3 py-1.5 text-xs text-popover-foreground shadow-md">
            <Spinner decorative className="size-3.5" /> Connection lost. Reconnecting…
          </span>
        )}
      </div>
      <CommandPalette current={current} />
      <ShortcutsDialog />
      <FormDialog className="sm:max-w-md" open={newWorkspaceOpen} onOpenChange={openNewWorkspace}>
        <NewWorkspaceForm />
      </FormDialog>
    </SidebarProvider>
  )
}
