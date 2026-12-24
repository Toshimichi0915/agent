import { cn } from "cn"
import {
  ContainerIcon,
  CpuIcon,
  GlobeIcon,
  KeyRoundIcon,
  PencilIcon,
  PlusIcon,
  RotateCwIcon,
  SettingsIcon,
  SlidersHorizontalIcon,
  SquareTerminalIcon,
  TicketIcon,
  Trash2Icon,
  UserIcon,
  UsersIcon,
} from "lucide-react"
import * as React from "react"
import { Link } from "react-router"

import { CidrEditor, DialogForm, FieldBlock, FormDialog, RadioCards, useEdit, type Pending } from "@/components/editors"
import { CredentialsManager, McpManager } from "@/components/resources"
import { CheckSandboxesList } from "@/components/schedule-checks"
import { ServiceSandboxesList } from "@/components/service-sandbox"
import { BlockedNotice } from "@/components/sessions"
import {
  BlockedDialog,
  Callout,
  CommitInput,
  CopyField,
  EmptyState,
  NOT_BLOCKED,
  PageHeader,
  Pill,
  PLATFORM_NAME,
  PLATFORMS,
  RevealDialog,
  Row,
  RowButton,
  RowMenu,
  Rows,
  Section,
  toastResult,
  UnavailableMenuItem,
  type Reveal,
} from "@/components/shared"
import { ShellsList, SshKeysList } from "@/components/ssh"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Switch } from "@/components/ui/switch"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { WebSandboxesList } from "@/components/web"
import { useBusy } from "@/hooks/use-busy"
import { useRemote } from "@/hooks/use-remote"
import {
  addGroupMember,
  createInvite,
  createWorkspace,
  deleteGroup,
  purgeImageCache,
  removeGroupMember,
  resetUserPassword,
  revokeInvite,
  saveGroup,
  setExternalId,
  setGlobalDailyUsd,
  setGroupAdmin,
  setPaused,
  setUserDisabled,
  setUserRole,
  updateWorkspace,
  type Result,
} from "@/lib/actions"
import { bytes, fullTime, isPast, listAnd, mb, plural, relTime, resetTime, usd } from "@/lib/format"
import { activeAdmins, isOnlyAdmin, ownerLabel, uncoveredFor, userName } from "@/lib/perms"
import { defaultPreset, workspacePreset } from "@/lib/presets"
import { servicesOn } from "@/lib/services"
import { startBlocked } from "@/lib/sessions"
import { confirm, useDb, useMe } from "@/lib/store"
import { toast } from "@/lib/toast"
import type { CidrRule, Group, ID, ImageCacheStatus, Platform, Role, Snapshot, User, Workspace } from "@/lib/types"
import { isLikelyApex } from "@/lib/web"
import { confirmDeleteWorkspace } from "./account"
import { AiModels } from "./providers"
import { Relay } from "./relay"
import { ChatTriggers, DataSources, Integrations } from "./sources"

function onlyAdminNote(db: Snapshot, userId: ID, groups: Group[] = db.groups): string {
  const only = groups.filter((g) => isOnlyAdmin(db, g.id, userId))
  if (!only.length) return ""
  const one = only.length === 1
  const owning = db.workspaces.some((w) => w.ownerKind === "group" && only.some((g) => g.id === w.ownerId))
  return `${userName(db, userId)} is the only admin of ${listAnd(only.map((g) => g.name))}. ${
    owning
      ? `Web apps and services in ${one ? "its" : "their"} workspaces stop, scheduled runs there are blocked and nobody can manage those workspaces until someone else is made an admin. That admin then has to start the web apps and services again.`
      : `Until someone else is made an admin, nobody can manage ${one ? "that group" : "those groups"}.`
  }`
}

function ExternalIdsForm({ user, onDone }: { user: User; onDone: () => void }) {
  const [vals, setVals] = React.useState<Record<Platform, string>>({
    slack: user.externalIds.slack ?? "",
    discord: user.externalIds.discord ?? "",
    github: user.externalIds.github ?? "",
  })
  return (
    <DialogForm
      title={`Linked chat accounts for ${user.username}`}
      description="hortus uses these IDs to recognise the user in Slack, Discord and GitHub. Leave a field empty to unlink."
      submitLabel="Save"
      save={async (): Promise<Result> => {
        for (const p of PLATFORMS) {
          if (vals[p].trim() === (user.externalIds[p] ?? "")) continue
          const r = await setExternalId(user.id, p, vals[p])
          if (!r.ok) return { ...r, error: `${PLATFORM_NAME[p]}: ${r.error}` }
        }
        return { ok: true, value: null }
      }}
      onSaved={() => {
        toast.success("Linked accounts updated")
        onDone()
      }}
      onCancel={onDone}
    >
      {(
        [
          ["slack", "Slack member ID", "U02ABCDEF"],
          ["discord", "Discord user ID", "280000000000000000"],
          ["github", "GitHub username", "octocat"],
        ] as const
      ).map(([p, label, ph]) => (
        <FieldBlock key={p} label={label} htmlFor={`ext-${p}`}>
          <Input
            id={`ext-${p}`}
            value={vals[p]}
            placeholder={ph}
            maxLength={200}
            onChange={(e) => setVals((v) => ({ ...v, [p]: e.target.value }))}
            className="font-mono text-[0.8125rem]"
          />
        </FieldBlock>
      ))}
    </DialogForm>
  )
}

function Users() {
  const db = useDb()
  const me = useMe()
  const ext = useEdit<User>()
  const keysOf = useEdit<User>()
  const [reveal, setReveal] = React.useState<Reveal>(null)
  const [, run] = useBusy()

  const disable = (u: User) =>
    run(async () => {
      if (u.disabled) return toastResult(await setUserDisabled(u.id, false), `${u.username} enabled`)
      const personal = db.workspaces.filter((w) => w.ownerKind === "user" && w.ownerId === u.id).length
      const onlyAdmin = onlyAdminNote(db, u.id)
      const okd = await confirm({
        title: `Disable ${u.username}?`,
        description: (
          <>
            <p>They are signed out everywhere and can't sign in again until re-enabled.</p>
            <ul className="list-disc space-y-0.5 pl-5">
              <li>Sessions they are driving are aborted or handed back as “waiting”.</li>
              <li>Their SSH connections are closed and their SSH keys stop working.</li>
              {personal > 0 && <li>Sessions in their {plural(personal, "personal workspace")} are aborted, and web apps and services there stop.</li>}
              <li>Their pending approvals are voided. Their data is kept.</li>
              {onlyAdmin && <li>{onlyAdmin}</li>}
            </ul>
          </>
        ),
        confirmText: "Disable user",
        destructive: true,
      })
      if (okd) toastResult(await setUserDisabled(u.id, true), `${u.username} disabled`)
    })
  const promote = (u: User) =>
    run(async () => {
      if (
        await confirm({
          title: `Make ${u.username} a System Admin?`,
          description: "System Admins can manage every user, workspace, credential and system setting.",
          confirmText: "Make System Admin",
        })
      )
        toastResult(await setUserRole(u.id, "system_admin"), "Role updated")
    })
  const demote = (u: User) =>
    run(async () => {
      const okd = await confirm(
        u.id === me.id
          ? {
              title: "Remove your own System Admin role?",
              description: "You will lose the admin pages immediately and can't undo this yourself. Only another System Admin can give the role back.",
              confirmText: "Remove my admin role",
              destructive: true,
            }
          : {
              title: `Remove ${u.username}'s System Admin role?`,
              description: `${u.username} will no longer be able to manage users, workspaces, credentials or system settings.`,
              confirmText: "Remove role",
            },
      )
      if (okd) toastResult(await setUserRole(u.id, "member"), "Role updated")
    })
  const reset = (u: User) =>
    run(async () => {
      if (
        !(await confirm({
          title: `Reset password for ${u.username}?`,
          description: "A temporary password is generated and all of their Console sessions are ended. Passkeys keep working.",
          confirmText: "Reset password",
        }))
      )
        return
      const r = await resetUserPassword(u.id)
      if (toastResult(r))
        setReveal({
          title: "Temporary password",
          description: `Give this to ${u.username} over a trusted channel. They should change it after signing in.`,
          value: r.value,
        })
    })

  return (
    <>
      <PageHeader
        title="Users"
        description="Everyone with a hortus account. New users join with a one-time invite code."
        actions={
          <Button asChild>
            <Link to="/settings/admin/invites">
              <TicketIcon /> Invite user
            </Link>
          </Button>
        }
      />
      <div className="overflow-hidden rounded-xl border bg-card">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>User</TableHead>
              <TableHead className="hidden md:table-cell">Groups</TableHead>
              <TableHead className="hidden lg:table-cell">Sign-in</TableHead>
              <TableHead className="w-12">
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {db.users.map((u) => {
              const groups = db.groups.filter((g) => g.members.some((m) => m.userId === u.id))
              const ids = PLATFORMS.filter((p) => u.externalIds[p])
              const sshKeys = db.sshKeys.filter((k) => k.userId === u.id).length
              const admin = u.role === "system_admin"
              const self = u.id === me.id
              return (
                <TableRow key={u.id} className={cn(u.disabled && "text-muted-foreground")}>
                  <TableCell>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium">{u.username}</span>
                      {self && <span className="text-xs text-muted-foreground">(you)</span>}
                      {admin && <Pill tone="violet">System Admin</Pill>}
                      {u.disabled && <Pill tone="amber">Disabled</Pill>}
                    </div>
                    <p className="text-xs text-muted-foreground" title={fullTime(u.created)}>
                      Joined {relTime(u.created)}
                      {ids.length ? ` · linked: ${ids.map((p) => PLATFORM_NAME[p]).join(", ")}` : ""}
                    </p>
                  </TableCell>
                  <TableCell className="hidden text-[0.8125rem] whitespace-normal md:table-cell">
                    {groups.length ? (
                      groups.map((g) => `${g.name}${g.members.find((m) => m.userId === u.id)?.isAdmin ? " (admin)" : ""}`).join(", ")
                    ) : (
                      <span className="text-muted-foreground">—</span>
                    )}
                  </TableCell>
                  <TableCell className="hidden text-[0.8125rem] lg:table-cell">
                    {[u.hasPassword && "Password", u.passkeyCount ? plural(u.passkeyCount, "passkey") : ""].filter(Boolean).join(" + ") || "None"}
                    {sshKeys > 0 && <span className="block text-xs text-muted-foreground">{plural(sshKeys, "SSH key")}</span>}
                  </TableCell>
                  <TableCell>
                    <RowMenu label={`Actions for ${u.username}`}>
                      <DropdownMenuItem onSelect={() => ext.open(u)}>
                        <PencilIcon /> Linked chat accounts
                      </DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => keysOf.open(u)}>
                        <KeyRoundIcon /> SSH keys
                      </DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => void (admin ? demote(u) : promote(u))}>
                        <UserIcon /> {admin ? "Remove System Admin role" : "Make System Admin"}
                      </DropdownMenuItem>
                      {self ? (
                        <UnavailableMenuItem why="To change your own password, go to Security → Change password.">
                          <RotateCwIcon /> Reset password
                        </UnavailableMenuItem>
                      ) : (
                        <DropdownMenuItem onSelect={() => void reset(u)}>
                          <RotateCwIcon /> Reset password
                        </DropdownMenuItem>
                      )}
                      <DropdownMenuSeparator />
                      {self ? (
                        <UnavailableMenuItem why="You can't disable your own account.">Disable user</UnavailableMenuItem>
                      ) : (
                        <DropdownMenuItem variant={u.disabled ? "default" : "destructive"} onSelect={() => void disable(u)}>
                          {u.disabled ? "Enable user" : "Disable user"}
                        </DropdownMenuItem>
                      )}
                    </RowMenu>
                  </TableCell>
                </TableRow>
              )
            })}
          </TableBody>
        </Table>
      </div>
      <p className="mt-2 text-xs text-muted-foreground">Users can't be deleted, only disabled, so that session history keeps its author.</p>
      <FormDialog className="sm:max-w-md" {...ext.dialog}>
        {ext.item && <ExternalIdsForm user={ext.item} onDone={ext.close} />}
      </FormDialog>
      <Dialog {...keysOf.dialog}>
        <DialogContent className="max-h-[92svh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>SSH keys of {keysOf.item?.username}</DialogTitle>
            <DialogDescription>
              Delete a key if it may be lost or stolen. Every SSH connection that signed in with it is closed immediately. Only {keysOf.item?.username} can add
              keys.
            </DialogDescription>
          </DialogHeader>
          {keysOf.item && <SshKeysList userId={keysOf.item.id} asAdmin />}
        </DialogContent>
      </Dialog>
      <RevealDialog data={reveal} onClose={() => setReveal(null)} />
    </>
  )
}

function InviteForm({ onDone, onCreated }: { onDone: () => void; onCreated: (code: string, days: number) => void }) {
  const [role, setRole] = React.useState<Role>("member")
  const [days, setDays] = React.useState("7")
  return (
    <DialogForm
      title="New invite"
      description="The person chooses their own username and sign-in method when they enroll."
      submitLabel="Create invite"
      save={() => createInvite(role, Number(days))}
      onSaved={(code) => {
        onDone()
        onCreated(code, Number(days))
      }}
      onCancel={onDone}
    >
      <FieldBlock label="Role">
        <RadioCards
          idPrefix="inv"
          className="sm:grid-cols-2"
          value={role}
          onChange={setRole}
          options={[
            ["member", "Member", "Uses workspaces they're added to"],
            ["system_admin", "System Admin", "Full control of this hortus instance"],
          ]}
        />
      </FieldBlock>
      <FieldBlock label="Valid for (days)" htmlFor="inv-days" hint="1 to 30 days.">
        <Input id="inv-days" type="number" min={1} max={30} value={days} onChange={(e) => setDays(e.target.value)} className="w-28" />
      </FieldBlock>
    </DialogForm>
  )
}

function Invites() {
  const db = useDb()
  const [open, setOpen] = React.useState(false)
  const [reveal, setReveal] = React.useState<Reveal>(null)
  const [, run] = useBusy()
  const remove = (id: ID, title: string, expired: boolean) =>
    run(async () => {
      if (
        !expired &&
        !(await confirm({
          title: `Revoke the ${title}?`,
          description: "Its code stops working at once. If you already sent it to someone, they will need a new invite.",
          confirmText: "Revoke invite",
          destructive: true,
        }))
      )
        return
      toastResult(await revokeInvite(id), expired ? "Invite removed" : "Invite revoked")
    })
  return (
    <>
      <PageHeader
        title="Invites"
        description="One-time codes that let someone create an account. Each code works once and expires."
        actions={
          <Button onClick={() => setOpen(true)}>
            <PlusIcon /> New invite
          </Button>
        }
      />
      {db.enrollCodes.length === 0 ? (
        <EmptyState icon={<TicketIcon />} title="No outstanding invites" description="Create an invite code and send it to the person you want to add." />
      ) : (
        <ul className="divide-y rounded-xl border bg-card">
          {db.enrollCodes.map((c) => {
            const expired = isPast(c.expiresAt)
            const what = `${c.role === "system_admin" ? "System Admin" : "Member"} invite`
            const when = `${expired ? "expired" : "expires"} ${relTime(c.expiresAt)}`
            return (
              <li key={c.id} className="flex items-center gap-3 px-4 py-3">
                <TicketIcon className="size-4 shrink-0 text-muted-foreground" />
                <div className="min-w-0 flex-1">
                  <p className="flex flex-wrap items-center gap-1.5 text-sm font-medium">
                    <span title={fullTime(c.expiresAt)}>
                      {what}, {when}
                    </span>
                    {expired && <Pill tone="amber">Expired</Pill>}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    Created by {c.createdBy ? userName(db, c.createdBy) : "the operator"} · ID <span className="font-mono">{c.id}</span> (not the invite code,
                    which is shown only once)
                  </p>
                </div>
                <RowButton
                  variant="outline"
                  size="sm"
                  aria-label={`${expired ? "Remove" : "Revoke"} the ${what} that ${when}`}
                  onClick={() => void remove(c.id, `${what} that ${when}`, expired)}
                >
                  {expired ? "Remove" : "Revoke"}
                </RowButton>
              </li>
            )
          })}
        </ul>
      )}
      <FormDialog className="sm:max-w-md" open={open} onOpenChange={setOpen}>
        <InviteForm
          onDone={() => setOpen(false)}
          onCreated={(code, days) =>
            setReveal({
              title: "Invite code created",
              description: `Send this code to the new user. It works once and expires in ${plural(days, "day")}.`,
              value: code,
              extra: (
                <div className="space-y-1.5">
                  <p className="text-[0.8125rem] text-muted-foreground">
                    Or send this link instead. It opens the sign-up page with the code already filled in.
                  </p>
                  <CopyField value={`${db.consoleUrl}/enroll?code=${code}`} label="Copy link" />
                </div>
              ),
            })
          }
        />
      </FormDialog>
      <RevealDialog data={reveal} onClose={() => setReveal(null)} />
    </>
  )
}

function GroupNameForm({ group, onDone }: { group: Group | null; onDone: () => void }) {
  const [name, setName] = React.useState(group?.name ?? "")
  return (
    <DialogForm
      title={group ? "Rename group" : "New group"}
      description={group ? "The new name appears everywhere the group is referenced." : "Add members after creating the group."}
      submitLabel={group ? "Rename" : "Create group"}
      canSubmit={!!name.trim()}
      save={() => saveGroup(group?.id ?? null, name)}
      onSaved={() => {
        toast.success(group ? "Group renamed" : "Group created")
        onDone()
      }}
      onCancel={onDone}
    >
      <FieldBlock label="Group name" htmlFor="group-name">
        <Input id="group-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="platform" autoFocus />
      </FieldBlock>
    </DialogForm>
  )
}

function Groups() {
  const db = useDb()
  const name = useEdit<Group>()
  const [blocked, setBlocked] = React.useState(NOT_BLOCKED)
  const [adding, setAdding] = React.useState<Record<ID, string>>({})
  const [busy, run] = useBusy()
  const workspacesOf = (g: Group) => db.workspaces.filter((w) => w.ownerKind === "group" && w.ownerId === g.id)

  const remove = (g: Group) => {
    const scope = `group:${g.id}`
    const items = [
      ...workspacesOf(g).map((w) => `Workspace “${w.name}”`),
      ...db.credentials.filter((c) => c.scope === scope).map((c) => `Credential “${c.name}”`),
      ...db.mcpServers.filter((m) => m.scope === scope).map((m) => `Connector “${m.name}”`),
    ]
    if (items.length)
      return setBlocked({
        open: true,
        title: `“${g.name}” can't be deleted yet`,
        description: "The group still owns the items below. Delete them first, then delete the group.",
        items,
      })
    void run(async () => {
      if (
        await confirm({
          title: `Delete group “${g.name}”?`,
          description: "Its members lose access granted through this group, and it is removed from every access list. This cannot be undone.",
          confirmText: "Delete group",
          destructive: true,
        })
      )
        toastResult(await deleteGroup(g.id), "Group deleted")
    })
  }

  const addMember = (g: Group, uid: ID) =>
    run(async () => {
      const who = userName(db, uid)
      const ws = workspacesOf(g)
      const broken = ws.flatMap((w) => uncoveredFor(db, w, uid).map((resource) => `“${resource}” on ${w.name}`))
      const okd = await confirm({
        title: `Add ${who} to ${g.name}?`,
        description: ws.length ? (
          <>
            <p>
              {who} will immediately get access to everything in {listAnd(ws.map((w) => w.name))}:
            </p>
            <ul className="list-disc space-y-0.5 pl-5">
              <li>all files, caches and uploads already there</li>
              <li>the history and logs of past sessions</li>
              <li>the credentials and connectors enabled on {ws.length === 1 ? "it" : "them"}</li>
            </ul>
            {broken.length > 0 && (
              <p className="rounded-lg border border-amber-600/30 bg-amber-500/10 px-3 py-2 text-amber-900 dark:text-amber-200">
                {who} isn't on the access list of:
                <span className="my-1 block">
                  {broken.map((b) => (
                    <span key={b} className="block">
                      • {b}
                    </span>
                  ))}
                </span>
                Until that is fixed, {ws.length === 1 ? "that workspace" : "those workspaces"} will need setup and can't run sessions.
              </p>
            )}
          </>
        ) : (
          `${g.name} doesn't own any workspaces yet. ${who} will get access to the ones it owns in the future.`
        ),
        confirmText: "Add member",
      })
      if (!okd) return
      if (toastResult(await addGroupMember(g.id, uid), `${who} added to ${g.name}`)) setAdding((a) => ({ ...a, [g.id]: "" }))
    })

  const toggleAdmin = (g: Group, uid: ID, on: boolean) =>
    run(async () => {
      const who = userName(db, uid)
      if (!on) {
        const onlyAdmin = onlyAdminNote(db, uid, [g])
        const okd = await confirm({
          title: `Remove ${who} as an admin of ${g.name}?`,
          description: `${who} stays a member but can no longer change settings, approve schedules or manage shared credentials in this group's workspaces. ${onlyAdmin}`,
          confirmText: "Remove admin rights",
          destructive: !!onlyAdmin,
        })
        if (!okd) return
      }
      toastResult(await setGroupAdmin(g.id, uid, on), on ? `${who} is now an admin of ${g.name}` : `${who} is no longer an admin of ${g.name}`)
    })

  const removeMember = (g: Group, uid: ID) =>
    run(async () => {
      const ws = workspacesOf(g).map((w) => w.name)
      const okd = await confirm({
        title: `Remove ${userName(db, uid)} from ${g.name}?`,
        description: `${ws.length ? `They lose access to ${ws.join(", ")} immediately. Sessions they are driving there are aborted or handed back, their pending approvals are voided, their SSH connections there are closed and their SSH home folders on those workspaces are deleted.` : "They lose access granted through this group."} ${onlyAdminNote(db, uid, [g])}`,
        confirmText: "Remove member",
        destructive: true,
      })
      if (okd) toastResult(await removeGroupMember(g.id, uid), "Member removed")
    })

  return (
    <>
      <PageHeader
        title="Groups"
        description="Groups own shared workspaces and appear on access lists. Group admins are Workspace Admins of every workspace their group owns."
        actions={
          <Button onClick={() => name.open()}>
            <PlusIcon /> New group
          </Button>
        }
      />
      {db.groups.length === 0 && <EmptyState icon={<UsersIcon />} title="No groups yet" description="Create a group to share a workspace with a team." />}
      <div className="space-y-4">
        {db.groups.map((g) => {
          const ws = workspacesOf(g)
          const candidates = db.users.filter((u) => !u.disabled && !g.members.some((m) => m.userId === u.id))
          return (
            <section key={g.id} aria-label={`Group ${g.name}`} className="rounded-xl border bg-card">
              <header className="flex items-center gap-3 border-b px-4 py-3">
                <UsersIcon className="size-4 shrink-0 text-muted-foreground" />
                <div className="min-w-0 flex-1">
                  <h2 className="text-sm font-semibold">{g.name}</h2>
                  <p className="truncate text-xs text-muted-foreground">
                    {plural(g.members.length, "member")} · {ws.length ? `owns ${ws.map((w) => w.name).join(", ")}` : "owns no workspaces"}
                  </p>
                </div>
                <RowMenu label={`Actions for group ${g.name}`}>
                  <DropdownMenuItem onSelect={() => name.open(g)}>
                    <PencilIcon /> Rename
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem variant="destructive" onSelect={() => remove(g)}>
                    <Trash2Icon /> Delete group
                  </DropdownMenuItem>
                </RowMenu>
              </header>
              {activeAdmins(db, g.id).length === 0 && ws.length > 0 && (
                <div className="border-b p-3">
                  <Callout tone="amber" title="No active group admin">
                    Nobody can manage this group's workspaces, and their scheduled runs are blocked. Make a member an admin.
                  </Callout>
                </div>
              )}
              <ul className="divide-y">
                {g.members.map((m) => {
                  const u = db.users.find((x) => x.id === m.userId)
                  const username = u?.username ?? m.userId
                  return (
                    <li key={m.userId} className="flex items-center gap-3 px-4 py-2">
                      <span className="min-w-0 flex-1 truncate text-sm">
                        {username} {u?.disabled && <span className="text-xs text-muted-foreground">(disabled)</span>}
                      </span>
                      <label className="flex items-center gap-2 text-[0.8125rem] text-muted-foreground">
                        <Checkbox
                          checked={m.isAdmin}
                          aria-disabled={busy || undefined}
                          aria-label={`${username} is an admin of ${g.name}`}
                          onCheckedChange={(c) => void toggleAdmin(g, m.userId, !!c)}
                        />
                        Admin
                      </label>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="text-muted-foreground hover:text-destructive"
                        aria-disabled={busy || undefined}
                        aria-label={`Remove ${username} from ${g.name}`}
                        onClick={() => void removeMember(g, m.userId)}
                      >
                        Remove
                      </Button>
                    </li>
                  )
                })}
                {g.members.length === 0 && <li className="px-4 py-3 text-sm text-muted-foreground">No members yet.</li>}
              </ul>
              <form
                className="flex flex-wrap items-center gap-2 border-t px-4 py-3"
                onSubmit={(e) => {
                  e.preventDefault()
                  const uid = adding[g.id]
                  if (uid) void addMember(g, uid)
                }}
              >
                <NativeSelect
                  className="w-52"
                  aria-label={`User to add to ${g.name}`}
                  value={adding[g.id] ?? ""}
                  onChange={(e) => setAdding((a) => ({ ...a, [g.id]: e.target.value }))}
                  disabled={candidates.length === 0}
                >
                  <NativeSelectOption value="">{candidates.length ? "Choose a user…" : "Everyone is a member"}</NativeSelectOption>
                  {candidates.map((u) => (
                    <NativeSelectOption key={u.id} value={u.id}>
                      {u.username}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
                <Button type="submit" variant="outline" disabled={!adding[g.id]}>
                  <PlusIcon /> Add member
                </Button>
                <p className="w-full text-xs text-muted-foreground">New members can see everything already in this group's workspaces.</p>
              </form>
            </section>
          )
        })}
      </div>
      <BlockedDialog state={blocked} onOpenChange={(open) => setBlocked((s) => ({ ...s, open }))} />
      <FormDialog className="sm:max-w-md" {...name.dialog}>
        <GroupNameForm group={name.item} onDone={name.close} />
      </FormDialog>
    </>
  )
}

function WorkspaceLimitsForm({ workspace, onDone }: { workspace: Workspace; onDone: () => void }) {
  const [quota, setQuota] = React.useState(String(workspace.quotaMb))
  const [ceiling, setCeiling] = React.useState(String(workspace.maxDailyUsd))
  const [cidrs, setCidrs] = React.useState(workspace.egressAllowCidrs)
  const ranges = React.useRef<Pending<CidrRule>>(null)
  return (
    <DialogForm
      title={`Limits for ${workspace.name}`}
      description="Only System Admins can change these. They apply immediately."
      submitLabel="Save"
      save={() => {
        const egressAllowCidrs = ranges.current?.flush()
        return egressAllowCidrs ? updateWorkspace(workspace.id, { quotaMb: Number(quota), maxDailyUsd: Number(ceiling), egressAllowCidrs }) : null
      }}
      onSaved={() => {
        toast.success(`Limits for “${workspace.name}” updated`)
        onDone()
      }}
      onCancel={onDone}
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <FieldBlock label="Disk quota (MB)" htmlFor="wl-quota" hint="Sessions stop with an out-of-space error when the workspace grows past this.">
          <Input id="wl-quota" type="number" min={1} step={1} value={quota} onChange={(e) => setQuota(e.target.value)} required />
        </FieldBlock>
        <FieldBlock
          label="Daily ceiling ($ per day)"
          htmlFor="wl-ceiling"
          hint="The most a Workspace Admin may set as the daily budget. Lowering it also lowers the budget."
        >
          <Input id="wl-ceiling" type="number" min={0} step="any" value={ceiling} onChange={(e) => setCeiling(e.target.value)} required />
        </FieldBlock>
      </div>
      <FieldBlock
        label="Internal networks this workspace may reach"
        hint="Private and internal address ranges are blocked unless listed here (optionally limited to ports). While any range is listed, every session in this workspace gets automatic safety checks: on its actions in Execution and on its web lookups in Plan."
      >
        <CidrEditor ref={ranges} value={cidrs} onChange={setCidrs} />
      </FieldBlock>
    </DialogForm>
  )
}

function WorkspaceForm({ onDone }: { onDone: () => void }) {
  const db = useDb()
  const [name, setName] = React.useState("")
  const [kind, setKind] = React.useState<"group" | "user">(db.groups.length ? "group" : "user")
  const [owner, setOwner] = React.useState("")
  const [missing, setMissing] = React.useState(false)
  const [preset, setPreset] = React.useState("")
  const owners =
    kind === "group" ? db.groups.map((g) => ({ id: g.id, label: g.name })) : db.users.filter((u) => !u.disabled).map((u) => ({ id: u.id, label: u.username }))
  return (
    <DialogForm
      title="New workspace"
      description="Group workspaces are shared by everyone in the group. The owner can't be changed later."
      submitLabel="Create workspace"
      canSubmit={!!name.trim()}
      save={() => {
        setMissing(!owner)
        return owner ? createWorkspace({ name, ownerKind: kind, ownerId: owner, modelPresetId: preset || null }) : null
      }}
      onSaved={() => {
        toast.success(`Workspace “${name.trim()}” created`)
        onDone()
      }}
      onCancel={onDone}
    >
      <FieldBlock label="Name" htmlFor="aws-name">
        <Input id="aws-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="platform-api" autoFocus />
      </FieldBlock>
      <FieldBlock
        label="Owned by"
        hint={db.groups.length ? undefined : "There are no groups yet. To share a workspace with a team, first create a group under Admin → Groups."}
      >
        <RadioCards
          idPrefix="aws-kind"
          className="grid-cols-2"
          value={kind}
          onChange={(v) => (setKind(v), setOwner(""))}
          options={[
            ["group", "A group"],
            ["user", "A single user"],
          ]}
        />
      </FieldBlock>
      <FieldBlock
        label={kind === "group" ? "Group" : "User"}
        htmlFor="aws-owner"
        hint={kind === "user" ? "System Admins may exceed the per-user limit of personal workspaces." : undefined}
        error={missing && !owner ? (kind === "group" ? "Choose the owning group." : "Choose the owning user.") : null}
      >
        <NativeSelect id="aws-owner" className="w-full" value={owner} onChange={(e) => setOwner(e.target.value)}>
          <NativeSelectOption value="">{kind === "user" ? "Choose a user…" : db.groups.length ? "Choose a group…" : "No groups yet"}</NativeSelectOption>
          {owners.map((o) => (
            <NativeSelectOption key={o.id} value={o.id}>
              {o.label}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </FieldBlock>
      <FieldBlock
        label="AI models"
        htmlFor="aws-preset"
        hint="The model preset this workspace uses. Its Workspace Admins can change it later, except to presets only System Admins can choose."
      >
        <NativeSelect id="aws-preset" className="w-full" value={preset} onChange={(e) => setPreset(e.target.value)}>
          <NativeSelectOption value="">Use the default (now “{defaultPreset(db).name}”)</NativeSelectOption>
          {db.modelPresets.map((p) => (
            <NativeSelectOption key={p.id} value={p.id} disabled={p.needsSetup}>
              {p.name}
              {p.needsSetup ? " (needs setup)" : ""}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </FieldBlock>
    </DialogForm>
  )
}

function ImageCache() {
  const { data: cache, failure, reload } = useRemote<ImageCacheStatus>("/api/admin/oci-cache/status")
  const [busy, run] = useBusy()
  const purge = () =>
    run(async () => {
      const ok = await confirm({
        title: "Empty the image cache?",
        description:
          "Public images are downloaded from the internet again the next time they're needed, which takes longer. Running containers and volumes aren't touched.",
        confirmText: "Empty cache",
      })
      if (!ok) return
      const r = await purgeImageCache()
      if (toastResult(r)) toast.success(`Freed ${bytes(r.value.freedBytes)}`)
      reload()
    })
  return (
    <Section
      title="Container image cache"
      description="Public container images are downloaded once and shared by all sandboxes. Private images are never cached. When the cache is full, the images that weren't used for the longest time are removed."
    >
      <Rows>
        <Row
          label="Cache in use"
          description={
            cache
              ? `${bytes(cache.bytes)} of ${bytes(cache.maxBytes)}. Doesn't count toward any workspace's disk quota.${cache.on ? "" : " The cache is turned off in hortusd.json."}`
              : (failure?.error ?? "Loading…")
          }
        >
          <Button variant="outline" aria-disabled={busy || undefined} disabled={!cache?.bytes} onClick={() => void purge()}>
            Empty cache
          </Button>
        </Row>
      </Rows>
    </Section>
  )
}

function WholeDomainNote() {
  const { webHosting, admin } = useDb()
  const base = webHosting.baseDomain
  if (!base || !isLikelyApex(base)) return null
  return (
    <Callout title={`Web apps use all of ${base}`}>
      Sandboxes, the agent's web tools, webhooks, scheduled web address checks and remote connectors can't reach {base} or any address under it, even sites you
      host elsewhere. If you need those, set web.base_domain in hortusd.json to a subdomain such as apps.{base}. The addresses of all apps change then, and
      links to the current ones stop working.
      {admin?.relay?.enabled && " Change the domain for web apps in the Relay's configuration too: if the two differ, hortus can't connect to the Relay."}
    </Callout>
  )
}

function AdminWorkspaces() {
  const db = useDb()
  const [open, setOpen] = React.useState(false)
  const limits = useEdit<Workspace>()
  const [, run] = useBusy()
  return (
    <>
      <PageHeader
        title="Workspaces"
        description="Every workspace on this instance. You can create and delete them and set their AI model preset, quota, daily ceiling, network, SSH, web app and service rules; workspace-level settings belong to each workspace's admins."
        actions={
          <Button onClick={() => setOpen(true)}>
            <PlusIcon /> New workspace
          </Button>
        }
      />
      {db.workspaces.length === 0 ? (
        <EmptyState icon={<UsersIcon />} title="No workspaces yet" description="Create a workspace for a group, or let users create their own personal ones." />
      ) : (
        <div className="overflow-hidden rounded-xl border bg-card">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Workspace</TableHead>
                <TableHead className="hidden w-28 sm:table-cell">Disk quota</TableHead>
                <TableHead className="hidden w-52 md:table-cell">Daily budget</TableHead>
                <TableHead className="w-12">
                  <span className="sr-only">Actions</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {db.workspaces.map((w) => (
                <TableRow key={w.id}>
                  <TableCell className="max-w-0">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Link to={`/settings/workspace/${w.id}/general`} className="truncate font-medium hover:underline">
                        {w.name}
                      </Link>
                      {w.configInvalid && <Pill tone="amber">Needs setup</Pill>}
                      {w.egressAllowCidrs.length > 0 && <Pill>Internal network</Pill>}
                      {!w.sshEnabled ? <Pill>SSH off</Pill> : w.sshAllowInternalEgress && <Pill>SSH reaches internal network</Pill>}
                      {w.publicWebApps > 0 && <Pill tone="amber">Public web app</Pill>}
                      {w.webAllowInternalEgress && <Pill>Web apps reach internal network</Pill>}
                      {w.serviceAllowInternalEgress && <Pill>Services reach internal network</Pill>}
                    </div>
                    <p className="truncate text-xs text-muted-foreground">
                      {w.ownerKind === "group" ? `Group · ${ownerLabel(db, w)}` : `Personal · ${ownerLabel(db, w)}`} · Models: {workspacePreset(db, w).name}
                      {workspacePreset(db, w).id === w.modelPresetId ? "" : " (default)"}
                    </p>
                  </TableCell>
                  <TableCell className="hidden text-[0.8125rem] tabular-nums sm:table-cell">{mb(w.quotaMb)}</TableCell>
                  <TableCell className="hidden text-[0.8125rem] tabular-nums md:table-cell">
                    {usd(w.dailyUsd)} <span className="text-muted-foreground">(ceiling {usd(w.maxDailyUsd)})</span>
                  </TableCell>
                  <TableCell>
                    <RowMenu label={`Actions for ${w.name}`}>
                      <DropdownMenuItem onSelect={() => limits.open(w)}>
                        <SlidersHorizontalIcon /> Quota, ceiling & network
                      </DropdownMenuItem>
                      <DropdownMenuItem asChild>
                        <Link to={`/settings/workspace/${w.id}/models`}>
                          <CpuIcon /> AI models
                        </Link>
                      </DropdownMenuItem>
                      <DropdownMenuItem asChild>
                        <Link to={`/settings/workspace/${w.id}/ssh`}>
                          <SquareTerminalIcon /> SSH access
                        </Link>
                      </DropdownMenuItem>
                      <DropdownMenuItem asChild>
                        <Link to={`/settings/workspace/${w.id}/web`}>
                          <GlobeIcon /> Web apps
                        </Link>
                      </DropdownMenuItem>
                      <DropdownMenuItem asChild>
                        <Link to={`/settings/workspace/${w.id}/services`}>
                          <ContainerIcon /> Services & volumes
                        </Link>
                      </DropdownMenuItem>
                      <DropdownMenuItem asChild>
                        <Link to={`/settings/workspace/${w.id}/general`}>
                          <SettingsIcon /> Workspace settings
                        </Link>
                      </DropdownMenuItem>
                      <DropdownMenuSeparator />
                      <DropdownMenuItem variant="destructive" onSelect={() => void run(() => confirmDeleteWorkspace(w))}>
                        <Trash2Icon /> Delete workspace
                      </DropdownMenuItem>
                    </RowMenu>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
      <Section
        className="mt-8"
        title="SSH sandboxes"
        description={`Private sandboxes of people working on a workspace through SSH, SFTP or a code editor. Each stops by itself ${plural(db.limits.sshIdleMin, "minute")} after its last connection closes.`}
      >
        <ShellsList />
      </Section>
      <Section
        title="Web sandboxes"
        description={
          db.webHosting.baseDomain
            ? "One per workspace that hosts web apps. They keep running until their apps are turned off or someone stops them."
            : "Web hosting is turned off. To turn it on, set web.base_domain in hortusd.json and restart hortusd."
        }
      >
        <div className="space-y-3">
          <WholeDomainNote />
          <WebSandboxesList />
        </div>
      </Section>
      <Section
        title="Service sandboxes"
        description={
          servicesOn(db)
            ? `One per workspace that runs container services such as databases. They keep running until their services are turned off or someone stops them. At most ${db.serviceSettings.maxSandboxes} run at once.`
            : "Container services are turned off. To turn them on, set services.enabled to true in hortusd.json and restart hortusd."
        }
      >
        <ServiceSandboxesList />
      </Section>
      <Section
        title="Check sandboxes"
        description="One per workspace whose schedules run Command checks. Each shuts down by itself when no checks have run for a while. Other kinds of checks run on the hortus server without a sandbox."
      >
        <CheckSandboxesList />
      </Section>
      <ImageCache />
      <FormDialog {...limits.dialog}>{limits.item && <WorkspaceLimitsForm workspace={limits.item} onDone={limits.close} />}</FormDialog>
      <FormDialog className="sm:max-w-md" open={open} onOpenChange={setOpen}>
        <WorkspaceForm onDone={() => setOpen(false)} />
      </FormDialog>
    </>
  )
}

function Spending() {
  const db = useDb()
  const admin = db.admin
  const [busy, run] = useBusy()
  if (!admin) return null
  const pause = async (paused: boolean) => {
    const sure =
      !paused ||
      (await confirm({
        title: "Pause hortus?",
        description:
          "No model requests or new runs start while it is paused. A session someone is working in stops at its next step and can be continued after resuming. A scheduled run in progress ends as failed and can't be continued. Notify only schedules keep running, since they never use the AI.",
        confirmText: "Pause hortus",
      }))
    if (sure) toastResult(await setPaused(paused), paused ? "hortus is paused" : "hortus is running again")
  }
  return (
    <>
      <PageHeader
        title="Spending & pause"
        description={`What all workspaces together may spend in a day, and a switch that stops all agent work. Spending resets every day at ${resetTime()}.`}
      />
      <BlockedNotice block={startBlocked(db)} title="No agent can work right now" className="mb-6" />
      <Section title="Spending">
        <Rows>
          <Row label="Spent today" description="By all workspaces together.">
            <span className="text-sm tabular-nums">
              {usd(admin.spentTodayUsd)} of {usd(admin.globalDailyUsd)}
            </span>
          </Row>
          <Row
            label="Server-wide daily limit"
            htmlFor="g-daily"
            description="When it's used up, no agent can work in any workspace until the reset or until you raise it."
          >
            <CommitInput id="g-daily" type="number" prefix="$" suffix="/ day" value={admin.globalDailyUsd} onCommit={(v) => setGlobalDailyUsd(Number(v))} />
          </Row>
        </Rows>
      </Section>
      <Section title="Pause">
        <Rows>
          <Row
            label="Pause hortus"
            htmlFor="g-paused"
            description="While paused, no model requests or new runs start. A session someone is working in stops at its next step; a scheduled run in progress ends as failed. Notify only schedules keep running. Turn it off to resume."
          >
            <Switch id="g-paused" checked={admin.paused} aria-disabled={busy || undefined} onCheckedChange={(v) => void run(() => pause(v))} />
          </Row>
        </Rows>
      </Section>
    </>
  )
}

export function AdminSection({ section }: { section: string }) {
  switch (section) {
    case "users":
      return <Users />
    case "invites":
      return <Invites />
    case "groups":
      return <Groups />
    case "workspaces":
      return <AdminWorkspaces />
    case "providers":
      return <AiModels />
    case "integrations":
      return <Integrations />
    case "data-sources":
      return <DataSources />
    case "triggers":
      return <ChatTriggers />
    case "relay":
      return <Relay />
    case "spending":
      return <Spending />
    case "credentials":
      return (
        <>
          <PageHeader
            title="Credentials"
            description="Global credentials can be enabled on any workspace whose members are all on the access list. As a System Admin you can also edit or delete credentials owned by groups and users."
          />
          <CredentialsManager filter={(c) => c.scope === "global"} defaultScope="global" title="Global credentials" />
          <CredentialsManager
            filter={(c) => c.scope !== "global"}
            defaultScope="global"
            hideCreate
            title="Group and personal credentials"
            description="Owned by groups and individual users. Secret values are never displayed."
            emptyText="No group or personal credentials exist yet."
          />
        </>
      )
    case "mcp":
      return (
        <>
          <PageHeader title="Connectors" description="Global connectors can be enabled on any workspace whose members are all on the access list." />
          <McpManager filter={(m) => m.scope === "global"} defaultScope="global" title="Global connectors" />
          <McpManager
            filter={(m) => m.scope !== "global"}
            defaultScope="global"
            hideCreate
            title="Group and personal connectors"
            description="Owned by groups and individual users."
          />
        </>
      )
    default:
      return null
  }
}
