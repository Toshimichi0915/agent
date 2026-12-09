import { FolderKanbanIcon, KeyRoundIcon, MessagesSquareIcon, PlugIcon, SettingsIcon, SparklesIcon, SquarePenIcon } from "lucide-react"
import { Link, useParams } from "react-router"

import { TopBar, workspaceSessions } from "@/components/layout/app-shell"
import { ModeBadge, ScheduledBadge, StatusBadge } from "@/components/sessions"
import { EmptyState, IntegrityBadge, KindBadge, NeedsSetup, PageHeader, Pill, RolePill, ScopeBadge, Section } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { relTime } from "@/lib/format"
import { isMember, isSysAdmin, isWorkspaceAdmin, ownerLabel, workspaceMembers } from "@/lib/perms"
import { useDb, useMe } from "@/lib/store"
import type { Workspace } from "@/lib/types"

export function WorkspaceUnavailable({ workspace: w }: { workspace: Workspace | undefined }) {
  const me = useMe()
  return (
    <>
      <TopBar border>
        <h1 className="text-sm font-medium">Workspace</h1>
      </TopBar>
      <div className="mx-auto w-full max-w-3xl px-4 py-6 sm:px-8">
        <EmptyState
          icon={<FolderKanbanIcon />}
          title="Workspace not available"
          description={
            w
              ? "You aren't a member of this workspace. As a System Admin you can still open its settings."
              : "It may have been deleted, or you are not a member of it."
          }
          action={
            w && isSysAdmin(me) ? (
              <Button asChild variant="outline" size="sm">
                <Link to={`/settings/workspace/${w.id}/general`}>Open settings</Link>
              </Button>
            ) : undefined
          }
        />
      </div>
    </>
  )
}

const RECENT = 8

export function WorkspacePage() {
  const db = useDb()
  const me = useMe()
  const { wid } = useParams()
  const w = db.workspaces.find((x) => x.id === wid)
  if (!w || !isMember(db, me, w)) return <WorkspaceUnavailable workspace={w} />

  const settings = `/settings/workspace/${w.id}`
  const sessions = workspaceSessions(db.sessions, w)
  const members = db.users.filter((u) => workspaceMembers(db, w).includes(u.id))
  const credentials = db.credentials.filter((c) => w.enabledCredentialIds.includes(c.id))
  const connectors = db.mcpServers.filter((m) => w.enabledMcpServerIds.includes(m.id))
  return (
    <>
      <TopBar
        border
        actions={
          <>
            <Button asChild size="sm">
              <Link to={`/w/${w.id}/new`}>
                <SquarePenIcon /> New session
              </Link>
            </Button>
            <Button asChild variant="outline" size="sm">
              <Link to={`${settings}/general`}>
                <SettingsIcon /> <span className="max-sm:sr-only">Settings</span>
              </Link>
            </Button>
          </>
        }
      >
        <span className="truncate text-sm font-medium">{w.name}</span>
      </TopBar>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-3xl px-4 py-6 sm:px-8">
          <PageHeader
            title={w.name}
            description={
              w.ownerKind === "group"
                ? `A group workspace owned by ${ownerLabel(db, w)}. Everyone in the group can use it.`
                : "A personal workspace. Only its owner can use it."
            }
          />
          <NeedsSetup
            workspace={w}
            action={
              <Button asChild size="sm" variant="outline">
                <Link to={`${settings}/resources`}>Review</Link>
              </Button>
            }
          />
          <Section
            title="Recent sessions"
            description={
              sessions.length > RECENT ? `Showing the ${RECENT} newest of ${sessions.length}. All of them are in the sidebar and in search.` : undefined
            }
          >
            {sessions.length === 0 ? (
              <EmptyState
                icon={<MessagesSquareIcon />}
                title="No sessions yet"
                description="Start one to have the agent research or work on something in this workspace."
              />
            ) : (
              <ul className="divide-y rounded-xl border bg-card">
                {sessions.slice(0, RECENT).map((s) => (
                  <li key={s.id}>
                    <Link
                      to={`/w/${w.id}/s/${s.id}`}
                      className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5 outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                    >
                      <span className="min-w-0 flex-1 basis-40 truncate text-sm font-medium">{s.title}</span>
                      <span className="flex flex-wrap items-center gap-1.5">
                        {s.isScheduled && <ScheduledBadge plain />}
                        <ModeBadge mode={s.mode} plain />
                        <StatusBadge session={s} plain />
                        <span className="text-xs text-muted-foreground">{relTime(s.created)}</span>
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            )}
          </Section>
          <Section title="Members">
            <ul className="divide-y rounded-xl border bg-card">
              {members.map((u) => (
                <li key={u.id} className="flex items-center gap-3 px-4 py-2.5">
                  <span className="min-w-0 flex-1 truncate text-sm">
                    {u.username} {u.id === me.id && <span className="text-muted-foreground">(you)</span>}
                  </span>
                  {u.disabled && <Pill tone="amber">Disabled</Pill>}
                  <RolePill admin={isWorkspaceAdmin(db, u, w)} />
                </li>
              ))}
            </ul>
          </Section>
          <Section title="Credentials" description="Turned on for this workspace. A session never gets one without a person approving it.">
            {credentials.length === 0 ? (
              <EmptyState icon={<KeyRoundIcon />} title="No credentials turned on" />
            ) : (
              <ul className="divide-y rounded-xl border bg-card">
                {credentials.map((c) => (
                  <li key={c.id} className="flex flex-wrap items-center gap-1.5 px-4 py-2.5">
                    <span className="font-mono text-sm font-medium">{c.name}</span>
                    <KindBadge kind={c.kind} />
                    <ScopeBadge scope={c.scope} />
                    {c.description && <span className="w-full text-sm text-muted-foreground">{c.description}</span>}
                  </li>
                ))}
              </ul>
            )}
          </Section>
          <Section title="Connectors" description="Extra tools from other services that are turned on for this workspace.">
            {connectors.length === 0 ? (
              <EmptyState icon={<PlugIcon />} title="No connectors turned on" />
            ) : (
              <ul className="divide-y rounded-xl border bg-card">
                {connectors.map((m) => (
                  <li key={m.id} className="flex flex-wrap items-center gap-1.5 px-4 py-2.5">
                    <span className="font-mono text-sm font-medium">{m.name}</span>
                    <ScopeBadge scope={m.scope} />
                    <IntegrityBadge value={m.integrity} />
                    {m.description && <span className="w-full text-sm text-muted-foreground">{m.description}</span>}
                  </li>
                ))}
              </ul>
            )}
          </Section>
          <Section
            title="Instructions & skills"
            description="What the agent follows in every session here, together with each person's own instructions and skills."
            actions={
              <Button asChild variant="outline" size="sm">
                <Link to={`/w/${w.id}/instructions`}>
                  <SparklesIcon /> Open
                </Link>
              </Button>
            }
          >
            <p className="text-sm text-muted-foreground">
              {w.customInstructions.trim() ? "This workspace has its own instructions." : "No workspace instructions yet."} AGENTS.md files and skills in
              .agents/skills or .claude/skills are read from the workspace files too.
            </p>
          </Section>
          <Button asChild variant="outline">
            <Link to={`${settings}/resources`}>Manage access in settings</Link>
          </Button>
        </div>
      </div>
    </>
  )
}
