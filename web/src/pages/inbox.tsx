import { cn } from "cn"
import { BellIcon, CheckCheckIcon, ChevronRightIcon, MailIcon, MailOpenIcon, SettingsIcon } from "lucide-react"
import * as React from "react"
import { Link, useNavigate } from "react-router"

import { approvalTitle } from "@shared/wording"
import { TopBar } from "@/components/layout/app-shell"
import { PastRequests } from "@/components/past-requests"
import { EmptyState, IconBtn, PageHeader, Pill, Section, toastResult, type Tone } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { markNotificationsRead } from "@/lib/actions"
import { EVENT_LABEL } from "@/lib/events"
import { fullTime, plural, relTime } from "@/lib/format"
import { approvalSummary } from "@/lib/sessions"
import { useDb } from "@/lib/store"
import type { EventType } from "@/lib/types"

const NEEDS_YOU: EventType[] = [
  "plan_approval_needed",
  "credential_approval_needed",
  "mcp_approval_needed",
  "rollback_approval_needed",
  "schedule_approval_needed",
  "web_site_approval_needed",
  "service_approval_needed",
  "classifier_halted",
]
const PROBLEMS: EventType[] = [
  "session_failed",
  "budget_or_timeout_reached",
  "quota_exceeded",
  "workspace_config_invalid",
  "resource_revoked",
  "credential_revoked",
  "web_site_crashed",
  "web_vm_stopped",
  "service_crashed",
  "service_vm_stopped",
  "service_update_failed",
  "schedule_check_failed",
  "schedule_check_error",
  "relay_problem",
  "web_site_relay_problem",
  "web_site_purge_failed",
  "web_address_problem",
]
const WHOLE_SENTENCES: EventType[] = ["relay_problem", "web_site_purge_failed", "web_address_problem"]
const toneOf = (event: EventType): Tone => (NEEDS_YOU.includes(event) ? "amber" : PROBLEMS.includes(event) ? "rose" : "neutral")
const loggedSchedule = (url: string) => new URL(url, location.origin).searchParams.get("log")

function Approvals() {
  const db = useDb()
  if (!db.approvals.length) return null
  const mine = [...db.approvals].sort((a, b) => Number(b.canDecide) - Number(a.canDecide) || a.created.localeCompare(b.created))
  return (
    <Section title="Waiting for a decision" description="Requests from the agent in your workspaces. Open the session to read the request and decide.">
      <ul className="divide-y rounded-xl border bg-card">
        {mine.map((a) => {
          const session = db.sessions.find((s) => s.id === a.sessionId)
          const workspace = db.workspaces.find((w) => w.id === a.workspaceId)
          const summary = approvalSummary(a, db)
          return (
            <li key={a.id}>
              <Link
                to={`/w/${a.workspaceId}/s/${a.sessionId}`}
                className="flex items-center gap-3 px-4 py-3 outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              >
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-1.5">
                    <Pill tone={a.kind === "classifier_override" ? "rose" : "amber"}>{approvalTitle(a)}</Pill>
                    {!a.canDecide && <Pill>Someone else decides</Pill>}
                    <span className="text-xs text-muted-foreground" title={fullTime(a.created)}>
                      {workspace ? `${workspace.name} · ` : ""}
                      {relTime(a.created)}
                    </span>
                  </span>
                  <span className="mt-0.5 block truncate text-sm font-medium">{session?.title ?? "Session"}</span>
                  {summary && <span className="block truncate text-xs text-muted-foreground">{summary}</span>}
                </span>
                <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
              </Link>
            </li>
          )
        })}
      </ul>
    </Section>
  )
}

function Notifications() {
  const db = useDb()
  const [readOnOpen] = React.useState(() => new Set(db.notifications.filter((n) => n.read).map((n) => n.id)))
  const unreadFirst = [...db.notifications].sort((a, b) => Number(readOnOpen.has(a.id)) - Number(readOnOpen.has(b.id)))
  const unread = db.notifications.filter((n) => !n.read).length
  const mark = async (read: boolean, ids?: number[]) => void toastResult(await markNotificationsRead(read, ids))

  return (
    <Section
      title="Notifications"
      description={unread ? `${plural(unread, "unread notification")}. Unread ones are listed first.` : "You're all caught up."}
      actions={
        <Button
          variant="ghost"
          size="sm"
          aria-disabled={!unread || undefined}
          className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          onClick={() => unread && void mark(true)}
        >
          <CheckCheckIcon /> Mark all as read
        </Button>
      }
    >
      {unreadFirst.length === 0 ? (
        <EmptyState
          icon={<BellIcon />}
          title="No notifications yet"
          description="You'll be told here when a turn finishes, a request needs you, or something goes wrong."
        />
      ) : (
        <ul className="divide-y rounded-xl border bg-card">
          {unreadFirst.map((n) => {
            const workspace = db.workspaces.find((w) => w.id === n.workspaceId && w.name !== n.title)
            const news = n.eventType === "schedule_check_failed" && db.schedules.find((s) => s.id === loggedSchedule(n.consoleUrl))?.checkKind === "data_source"
            return (
              <li key={n.id} className="flex items-center gap-3 px-4 py-3">
                <span className={cn("size-2 shrink-0 rounded-full", !n.read && "bg-brand")} aria-hidden />
                <Link
                  to={n.consoleUrl}
                  onClick={() => !n.read && void mark(true, [n.id])}
                  className="min-w-0 flex-1 rounded outline-none focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <span className="flex flex-wrap items-center gap-1.5">
                    <Pill tone={news ? "sky" : toneOf(n.eventType)}>{EVENT_LABEL[n.eventType]}</Pill>
                    {!n.read && <span className="sr-only">Unread</span>}
                    <span className="text-xs text-muted-foreground" title={fullTime(n.created)}>
                      {workspace ? `${workspace.name} · ` : ""}
                      {relTime(n.created)}
                    </span>
                  </span>
                  <span className={cn("mt-0.5 block text-sm", WHOLE_SENTENCES.includes(n.eventType) ? "break-words" : "truncate", !n.read && "font-medium")}>
                    {n.title}
                  </span>
                </Link>
                <IconBtn label={n.read ? `Mark “${n.title}” as unread` : `Mark “${n.title}” as read`} size="icon-sm" onClick={() => void mark(!n.read, [n.id])}>
                  {n.read ? <MailIcon /> : <MailOpenIcon />}
                </IconBtn>
              </li>
            )
          })}
        </ul>
      )}
    </Section>
  )
}

export function InboxPage({ view }: { view: "updates" | "requests" }) {
  const navigate = useNavigate()
  const going = React.useRef<string>(view)
  React.useEffect(() => {
    going.current = view
  }, [view])
  const show = (next: string) => {
    if (next === going.current) return
    going.current = next
    void navigate(next === "requests" ? "/inbox/requests" : "/inbox")
  }
  return (
    <>
      <TopBar border>
        <span className="text-sm font-medium">Inbox</span>
      </TopBar>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-3xl px-4 py-6 sm:px-8">
          <PageHeader
            title="Inbox"
            description="Updates from your sessions and workspaces. Add a channel in the notification settings to also get them outside the Console."
            actions={
              <Button asChild variant="outline" size="sm">
                <Link to="/settings/notifications">
                  <SettingsIcon /> Notification settings
                </Link>
              </Button>
            }
          />
          <Tabs value={view} onValueChange={show}>
            <TabsList className="mb-4">
              <TabsTrigger value="updates">Updates</TabsTrigger>
              <TabsTrigger value="requests">Past requests</TabsTrigger>
            </TabsList>
            <TabsContent value="updates">
              <Approvals />
              <Notifications />
            </TabsContent>
            <TabsContent value="requests">
              <PastRequests />
            </TabsContent>
          </Tabs>
        </div>
      </div>
    </>
  )
}
