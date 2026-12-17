import { FingerprintIcon, LaptopIcon, LogOutIcon, PencilIcon, PlusIcon, SettingsIcon, SmartphoneIcon, Trash2Icon, UserIcon, UsersIcon } from "lucide-react"
import * as React from "react"
import { Link } from "react-router"

import { FRESH_SIGN_IN_MIN } from "@shared/model"
import { ChannelsManager } from "@/components/channels"
import { DialogForm, FieldBlock, FormDialog, RadioCards, useEdit } from "@/components/editors"
import { useLogout } from "@/components/layout/app-shell"
import { CredentialsManager, McpManager } from "@/components/resources"
import { Callout, EmptyState, IconBtn, PageHeader, Pill, PLATFORM_NAME, RolePill, Row, Rows, Section, toastResult } from "@/components/shared"
import { PersonalLibrarySection } from "@/components/skills"
import { SshKeysList } from "@/components/ssh"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { useBusy } from "@/hooks/use-busy"
import {
  addPasskey,
  deleteWorkspace,
  removePasskey,
  removePassword,
  renamePasskey,
  revokeConsoleSession,
  revokeOtherConsoleSessions,
  setPassword,
} from "@/lib/actions"
import { fullTime, mb, relTime } from "@/lib/format"
import { isSysAdmin, isWorkspaceAdmin, myWorkspaces, ownerLabel, personalWorkspaceLimit, personalWorkspaces } from "@/lib/perms"
import { confirm, useDb, useMe } from "@/lib/store"
import { useTheme } from "@/lib/theme"
import { toast } from "@/lib/toast"
import type { Passkey, Platform, Scope, Workspace } from "@/lib/types"
import { openNewWorkspace } from "@/lib/ui"

function Profile() {
  const db = useDb()
  const me = useMe()
  const signOut = useLogout()
  const [, run] = useBusy()
  const groups = db.groups.filter((g) => g.members.some((m) => m.userId === me.id))
  const ids = Object.entries(me.externalIds) as [Platform, string][]
  return (
    <>
      <PageHeader title="Profile" description="Your hortus account. Usernames are assigned at enrollment and can't be changed." />
      <Section>
        <Rows>
          <Row label="Username">
            <span className="font-mono text-sm">{me.username}</span>
          </Row>
          <Row
            label="Role"
            description={isSysAdmin(me) ? "You can manage users, workspaces and system settings." : "Workspace-level roles are listed under Groups below."}
          >
            <Pill>{isSysAdmin(me) ? "System Admin" : "Member"}</Pill>
          </Row>
          <Row label="Member since">
            <span className="text-sm text-muted-foreground" title={fullTime(me.created)}>
              {relTime(me.created)}
            </span>
          </Row>
        </Rows>
      </Section>
      <Section title="Groups" description="Groups own shared workspaces. Group admins are Workspace Admins of every workspace the group owns.">
        {groups.length === 0 ? (
          <EmptyState
            icon={<UsersIcon />}
            title="You're not in any group"
            description="A System Admin can add you to a group to share workspaces with your team."
          />
        ) : (
          <Rows>
            {groups.map((g) => {
              const admin = g.members.find((m) => m.userId === me.id)?.isAdmin
              const ws = db.workspaces.filter((w) => w.ownerKind === "group" && w.ownerId === g.id)
              return (
                <Row key={g.id} label={g.name} description={ws.length ? `Workspaces: ${ws.map((w) => w.name).join(", ")}` : "No workspaces yet"}>
                  <RolePill admin={admin} />
                </Row>
              )
            })}
          </Rows>
        )}
      </Section>
      <Section title="Linked chat accounts" description="Used to recognise you in Slack, Discord and GitHub. A System Admin manages these mappings.">
        {ids.length === 0 ? (
          <EmptyState icon={<UserIcon />} title="No linked accounts" description="Ask a System Admin to map your Slack, Discord or GitHub ID to your user." />
        ) : (
          <Rows>
            {ids.map(([platform, id]) => (
              <Row key={platform} label={PLATFORM_NAME[platform]}>
                <span className="font-mono text-[0.8125rem] text-muted-foreground">{id}</span>
              </Row>
            ))}
          </Rows>
        )}
      </Section>
      <Section>
        <Button variant="outline" onClick={() => void run(signOut)}>
          <LogOutIcon /> Sign out
        </Button>
      </Section>
    </>
  )
}

function PasswordForm({ has, onDone }: { has: boolean; onDone: () => void }) {
  const [cur, setCur] = React.useState("")
  const [pw, setPw] = React.useState("")
  const [pw2, setPw2] = React.useState("")
  const [mismatch, setMismatch] = React.useState(false)
  return (
    <DialogForm
      title={has ? "Change password" : "Set a password"}
      description="Changing your password signs you out everywhere else."
      submitLabel={has ? "Change password" : "Set password"}
      save={() => {
        setMismatch(pw !== pw2)
        return pw === pw2 ? setPassword(pw, has ? cur : undefined) : null
      }}
      onSaved={() => {
        toast.success(has ? "Password changed. Other browsers were signed out." : "Password set. Other browsers were signed out.")
        onDone()
      }}
      onCancel={onDone}
    >
      {has && (
        <FieldBlock label="Current password" htmlFor="pw-cur">
          <Input id="pw-cur" type="password" autoComplete="current-password" value={cur} onChange={(e) => setCur(e.target.value)} />
        </FieldBlock>
      )}
      <FieldBlock label="New password" htmlFor="pw-new" hint="At least 12 characters.">
        <Input id="pw-new" type="password" autoComplete="new-password" value={pw} onChange={(e) => setPw(e.target.value)} />
      </FieldBlock>
      <FieldBlock label="Confirm new password" htmlFor="pw-new2" error={mismatch && pw !== pw2 ? "The two passwords don't match." : null}>
        <Input id="pw-new2" type="password" autoComplete="new-password" value={pw2} onChange={(e) => setPw2(e.target.value)} />
      </FieldBlock>
    </DialogForm>
  )
}

function RemovePasswordForm({ onDone }: { onDone: () => void }) {
  const [current, setCurrent] = React.useState("")
  return (
    <DialogForm
      title="Remove your password?"
      description="You'll sign in with passkeys only. Make sure you have more than one passkey, or a System Admin will need to reset your account if you lose it."
      submitLabel="Remove password"
      canSubmit={!!current}
      destructive
      save={() => removePassword(current)}
      onSaved={() => {
        toast.success("Password removed")
        onDone()
      }}
      onCancel={onDone}
    >
      <FieldBlock label="Current password" htmlFor="pw-remove">
        <Input id="pw-remove" type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} />
      </FieldBlock>
    </DialogForm>
  )
}

function PasskeyForm({ passkey, onDone }: { passkey: Passkey | null; onDone: () => void }) {
  const [name, setName] = React.useState(passkey?.device ?? "")
  return (
    <DialogForm
      title={passkey ? "Rename passkey" : "Add a passkey"}
      description={
        passkey
          ? "Give it a name you'll recognise."
          : "Name this passkey, then your browser will ask you to confirm with your fingerprint, face or security key."
      }
      submitLabel={passkey ? "Rename" : "Continue"}
      canSubmit={!!name.trim()}
      save={() => (passkey ? renamePasskey(passkey.id, name) : addPasskey(name))}
      onSaved={() => {
        toast.success(passkey ? "Passkey renamed" : "Passkey added")
        onDone()
      }}
      onCancel={onDone}
    >
      <FieldBlock label="Name" htmlFor="pk-name">
        <Input id="pk-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="MacBook Touch ID" maxLength={64} autoFocus />
      </FieldBlock>
    </DialogForm>
  )
}

function Security() {
  const db = useDb()
  const me = useMe()
  const [pw, setPw] = React.useState({ open: false, remove: false })
  const closePw = () => setPw((s) => ({ ...s, open: false }))
  const pk = useEdit<Passkey>()
  const [, run] = useBusy()
  const onlySignIn = !me.hasPassword && db.passkeys.length <= 1
  const sessions = [...db.consoleSessions].sort((a, b) => Number(b.current) - Number(a.current))
  return (
    <>
      <PageHeader
        title="Security"
        description="hortus signs you in with a password, a passkey, or both. There is no email recovery: if you lose every method, a System Admin must reset your password."
      />
      <Section title="Password">
        <Rows>
          <Row
            label={me.hasPassword ? "Password is set" : "No password"}
            description={me.hasPassword ? "Use a long, unique password." : "You sign in with passkeys only."}
          >
            <Button variant="outline" onClick={() => setPw({ open: true, remove: false })}>
              {me.hasPassword ? "Change password" : "Set password"}
            </Button>
            {me.hasPassword && db.passkeys.length > 0 && (
              <Button variant="ghost" className="text-muted-foreground" onClick={() => setPw({ open: true, remove: true })}>
                Remove password
              </Button>
            )}
          </Row>
        </Rows>
      </Section>
      <Section
        title="Passkeys"
        description="Sign in with your fingerprint, face or a hardware security key. Passkeys can't be phished."
        actions={
          <Button variant="outline" onClick={() => pk.open()}>
            <PlusIcon /> Add passkey
          </Button>
        }
      >
        {db.passkeys.length === 0 ? (
          <EmptyState icon={<FingerprintIcon />} title="No passkeys yet" description="Add one to sign in faster and more securely." />
        ) : (
          <ul className="divide-y rounded-xl border bg-card">
            {db.passkeys.map((p) => (
              <li key={p.id} className="flex items-center gap-3 px-4 py-3">
                <FingerprintIcon className="size-4 shrink-0 text-muted-foreground" />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{p.device}</p>
                  <p className="text-xs text-muted-foreground">
                    Added {relTime(p.created)} · {p.lastUse ? `last used ${relTime(p.lastUse)}` : "never used"}
                  </p>
                </div>
                <IconBtn label={`Rename ${p.device}`} onClick={() => pk.open(p)}>
                  <PencilIcon />
                </IconBtn>
                <IconBtn
                  label={`Remove ${p.device}`}
                  disabled={onlySignIn}
                  onClick={() =>
                    void run(async () => {
                      if (
                        await confirm({
                          title: `Remove passkey “${p.device}”?`,
                          description: "You will no longer be able to sign in with it.",
                          confirmText: "Remove passkey",
                          destructive: true,
                        })
                      )
                        toastResult(await removePasskey(p.id), "Passkey removed")
                    })
                  }
                >
                  <Trash2Icon />
                </IconBtn>
              </li>
            ))}
          </ul>
        )}
        {onlySignIn && db.passkeys.length > 0 && (
          <p className="mt-2 text-xs text-muted-foreground">
            This passkey is your only way to sign in, so it can't be removed. Set a password or add another passkey first.
          </p>
        )}
      </Section>
      <Section
        title="Where you're signed in"
        description="Console sessions on your browsers and devices."
        actions={
          sessions.length > 1 && (
            <Button
              variant="outline"
              onClick={() =>
                void run(async () => {
                  if (
                    await confirm({
                      title: "Sign out of all other browsers?",
                      description: "Every Console session except this one is ended immediately.",
                      confirmText: "Sign out others",
                    })
                  )
                    toastResult(await revokeOtherConsoleSessions(), "Signed out of other browsers")
                })
              }
            >
              Sign out others
            </Button>
          )
        }
      >
        <ul className="divide-y rounded-xl border bg-card">
          {sessions.map((c) => (
            <li key={c.id} className="flex items-center gap-3 px-4 py-3">
              {/iphone|ios|android|mobile/i.test(c.device) ? (
                <SmartphoneIcon className="size-4 shrink-0 text-muted-foreground" />
              ) : (
                <LaptopIcon className="size-4 shrink-0 text-muted-foreground" />
              )}
              <div className="min-w-0 flex-1">
                <p className="flex flex-wrap items-center gap-1.5 text-sm font-medium">
                  {c.device} {c.current && <Pill tone="emerald">This browser</Pill>}
                </p>
                <p className="text-xs text-muted-foreground">
                  {c.address} · signed in {relTime(c.created)} · active {relTime(c.lastSeen)}
                </p>
              </div>
              {!c.current && (
                <Button variant="outline" size="sm" onClick={() => void run(async () => toastResult(await revokeConsoleSession(c.id), "Signed out"))}>
                  Sign out
                </Button>
              )}
            </li>
          ))}
        </ul>
      </Section>

      <FormDialog className="sm:max-w-md" open={pw.open} onOpenChange={closePw}>
        {pw.remove ? <RemovePasswordForm onDone={closePw} /> : <PasswordForm has={!!me.hasPassword} onDone={closePw} />}
      </FormDialog>
      <FormDialog className="sm:max-w-md" {...pk.dialog}>
        <PasskeyForm passkey={pk.item} onDone={pk.close} />
      </FormDialog>
    </>
  )
}

function SshKeys() {
  const db = useDb()
  const me = useMe()
  return (
    <>
      <PageHeader
        title="SSH keys"
        description="Public keys you use to connect to your workspaces with SSH, SFTP or a code editor. Each workspace shows the exact command on its SSH & SFTP page."
      />
      {!db.ssh && (
        <div className="mb-5">
          <Callout tone="amber">SSH is turned off on this hortus server, so these keys can't be used right now.</Callout>
        </div>
      )}
      <Section>
        <SshKeysList userId={me.id} />
      </Section>
      <p className="text-xs text-muted-foreground">
        Deleting a key immediately closes every SSH connection that signed in with it. Adding a key needs a sign-in from the last {FRESH_SIGN_IN_MIN} minutes.
      </p>
    </>
  )
}

function Appearance() {
  const { theme, setTheme } = useTheme()
  return (
    <>
      <PageHeader title="Appearance" description="Choose how the Console looks on this browser." />
      <Section title="Theme">
        <RadioCards
          idPrefix="theme"
          aria-label="Theme"
          className="sm:grid-cols-3"
          value={theme}
          onChange={setTheme}
          options={[
            ["system", "System", "Follow your device setting"],
            ["light", "Light"],
            ["dark", "Dark"],
          ]}
        />
      </Section>
    </>
  )
}

export async function confirmDeleteWorkspace(w: Workspace): Promise<boolean> {
  const okd = await confirm({
    title: `Delete workspace “${w.name}”?`,
    description: (
      <>
        <p>
          All files, uploads, members' SSH home folders, services with their volumes, session history, logs and settings of this workspace are permanently
          deleted. Active sessions are aborted and SSH connections closed immediately.
        </p>
        <p>This cannot be undone.</p>
      </>
    ),
    confirmText: "Delete workspace",
    destructive: true,
    requireText: w.name,
  })
  return okd && toastResult(await deleteWorkspace(w.id), `Workspace “${w.name}” deleted`)
}

function Workspaces() {
  const db = useDb()
  const me = useMe()
  const [, run] = useBusy()
  const personal = personalWorkspaces(db, me)
  const group = myWorkspaces(db, me).filter((w) => w.ownerKind === "group")
  const max = personalWorkspaceLimit(db, me)
  const row = (w: Workspace, canDelete: boolean) => (
    <li key={w.id} className="flex items-center gap-3 px-4 py-3">
      <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
        {w.ownerKind === "group" ? <UsersIcon className="size-4" /> : <UserIcon className="size-4" />}
      </div>
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-1.5 text-sm font-medium">
          <Link to={`/w/${w.id}`} className="truncate hover:underline">
            {w.name}
          </Link>
          {w.ownerKind === "group" && <RolePill admin={isWorkspaceAdmin(db, me, w)} />}
          {w.configInvalid && <Pill tone="amber">Needs setup</Pill>}
        </p>
        <p className="text-xs text-muted-foreground">
          {w.ownerKind === "group" ? `${ownerLabel(db, w)} · ` : ""}
          {mb(w.quotaMb)} disk quota · created {relTime(w.created)}
        </p>
      </div>
      <IconBtn label={`Settings for ${w.name}`} asChild>
        <Link to={`/settings/workspace/${w.id}/general`}>
          <SettingsIcon />
        </Link>
      </IconBtn>
      {canDelete && (
        <IconBtn label={`Delete ${w.name}`} onClick={() => void run(() => confirmDeleteWorkspace(w))}>
          <Trash2Icon />
        </IconBtn>
      )}
    </li>
  )
  return (
    <>
      <PageHeader
        title="Workspaces"
        description="A workspace is an isolated folder with its own files, credentials and session history. Keep work that shouldn't share secrets in separate workspaces."
      />
      <Section
        title={Number.isFinite(max) ? `Personal workspaces (${personal.length} of ${max})` : "Personal workspaces"}
        description="Only you can use these."
        actions={
          <Button onClick={() => openNewWorkspace()} disabled={personal.length >= max}>
            <PlusIcon /> New workspace
          </Button>
        }
      >
        {personal.length === 0 ? (
          <EmptyState icon={<UserIcon />} title="No personal workspaces" description="Create one to start working with hortus on your own." />
        ) : (
          <ul className="divide-y rounded-xl border bg-card">{personal.map((w) => row(w, true))}</ul>
        )}
        {personal.length >= max && <p className="mt-2 text-xs text-muted-foreground">You've reached the limit of {max}. Delete one to create another.</p>}
      </Section>
      <Section title="Group workspaces" description="Shared with everyone in the owning group. System Admins create and delete these.">
        {group.length === 0 ? (
          <EmptyState
            icon={<UsersIcon />}
            title="No group workspaces"
            description="You'll see shared workspaces here once a System Admin adds you to a group."
          />
        ) : (
          <ul className="divide-y rounded-xl border bg-card">{group.map((w) => row(w, false))}</ul>
        )}
      </Section>
    </>
  )
}

export function AccountSection({ section }: { section: string }) {
  const me = useMe()
  const scope: Scope = `user:${me.id}`
  switch (section) {
    case "profile":
      return <Profile />
    case "security":
      return <Security />
    case "instructions":
      return <PersonalLibrarySection />
    case "ssh-keys":
      return <SshKeys />
    case "appearance":
      return <Appearance />
    case "notifications":
      return (
        <>
          <PageHeader
            title="Notifications"
            description="Every notification appears in your Console inbox. Add channels to also receive them as a direct message or at a webhook."
          />
          <ChannelsManager
            ownerKind="user"
            ownerId={me.id}
            title="Your channels"
            description="Direct messages start with the actionable events; webhooks start with all events. Each channel can be changed, tested and turned off on its own."
          />
        </>
      )
    case "credentials":
      return (
        <>
          <PageHeader
            title="Credentials"
            description="Your personal secrets. They can be enabled only on your personal workspaces, and a session can use them only after you approve it."
          />
          <CredentialsManager
            filter={(c) => c.scope === scope}
            defaultScope={scope}
            title="Personal credentials"
            description="API keys the agent can use on your behalf."
          />
          <Callout>Credentials shared with a group live in a group workspace: open its settings and choose “Group credentials & connectors”.</Callout>
        </>
      )
    case "mcp":
      return (
        <>
          <PageHeader
            title="Connectors"
            description="Extra tools the agent can use in your personal workspaces. Connectors give the agent extra tools through a remote MCP server; their secrets never reach the agent."
          />
          <McpManager filter={(m) => m.scope === scope} defaultScope={scope} title="Personal connectors" />
          <Callout>Connectors shared with a group live in a group workspace: open its settings and choose “Group credentials & connectors”.</Callout>
        </>
      )
    case "workspaces":
      return <Workspaces />
    default:
      return null
  }
}
