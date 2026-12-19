import { HomeIcon, KeyRoundIcon, LogOutIcon, PlusIcon, SquareTerminalIcon, Trash2Icon } from "lucide-react"
import * as React from "react"
import { useNavigate } from "react-router"

import { FRESH_SIGN_IN_MIN, MAX_SSH_KEYS } from "@shared/model"
import { hortusProxyCommand, opensslProxyCommand } from "@shared/ssh"
import { DialogForm, FieldBlock, FormDialog, RadioCards } from "@/components/editors"
import { EmptyState, IconBtn, Mono, Pill, RowButton, toastResult } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Switch } from "@/components/ui/switch"
import { Textarea } from "@/components/ui/textarea"
import { useBusy } from "@/hooks/use-busy"
import { useRemote } from "@/hooks/use-remote"
import { addSshKey, deleteSshKey, logout, resetShellHome, stopShell } from "@/lib/actions"
import { useRowAction } from "@/lib/focus"
import { bytes, clockTime, fullTime, plural, relTime } from "@/lib/format"
import { isWorkspaceAdmin, userName, workspaceMembers } from "@/lib/perms"
import { KEY_TYPE_LABEL, shellOf } from "@/lib/ssh"
import { confirm, useDb, useMe } from "@/lib/store"
import { toast } from "@/lib/toast"
import type { DiskUsage, ID, ShellSandbox, SshKey, SshServer, Workspace } from "@/lib/types"

function ShellRow({ shell, showWorkspace }: { shell: ShellSandbox; showWorkspace: boolean }) {
  const db = useDb()
  const me = useMe()
  const [, run] = useBusy()
  const w = db.workspaces.find((x) => x.id === shell.workspaceId)
  const self = shell.userId === me.id
  const name = userName(db, shell.userId)
  const whose = self ? "your" : `${name}'s`
  const open = shell.connections.length
  const idle = shell.state === "idle"
  const since = shell.connections.map((c) => c.since).sort()[0]
  const unique = (values: string[]) => [...new Set(values)].join(", ")

  const stop = () =>
    run(async () => {
      const ok = await confirm({
        title: idle ? `Stop ${whose} idle SSH sandbox?` : `Disconnect ${whose} SSH sandbox?`,
        description: (
          <>
            {!idle && (
              <p>
                Every terminal, file transfer and editor window {self ? "you have" : "they have"} open to “{w?.name ?? "this workspace"}” closes now.
              </p>
            )}
            <p>
              Programs still running in the sandbox, such as dev servers, are stopped. Files in /workspace and the home folder are kept, and{" "}
              {self ? "you" : "they"} can connect again at any time.
            </p>
          </>
        ),
        confirmText: idle ? "Stop sandbox" : "Disconnect",
        destructive: true,
      })
      if (ok) toastResult(await stopShell(shell.workspaceId, shell.userId), idle ? "SSH sandbox stopped" : "Disconnected")
    })

  return (
    <li className="flex flex-wrap items-center gap-3 px-4 py-3">
      <SquareTerminalIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-1.5 text-sm font-medium">
          {name}
          {self && <span className="font-normal text-muted-foreground">(you)</span>}
          {showWorkspace && w && <span className="font-normal text-muted-foreground">on {w.name}</span>}
          {shell.state === "starting" ? (
            <Pill tone="sky">Starting</Pill>
          ) : idle ? (
            <Pill>Idle</Pill>
          ) : (
            <Pill tone="emerald">{plural(open, "connection")} open</Pill>
          )}
        </p>
        <p className="text-xs text-muted-foreground">
          {idle ? (
            `No connections open. Stops at ${clockTime(shell.stopsAt!)} unless ${self ? "you reconnect" : "they reconnect"}.`
          ) : (
            <>
              {since && <span title={fullTime(since)}>Connected {relTime(since)}</span>}
              {open > 0 && ` · from ${unique(shell.connections.map((c) => c.address))} · key: ${unique(shell.connections.map((c) => c.keyName))}`}
            </>
          )}
        </p>
      </div>
      <RowButton
        variant="outline"
        size="sm"
        aria-label={`${idle ? "Stop" : "Disconnect"} ${whose} SSH sandbox${showWorkspace && w ? ` on ${w.name}` : ""}`}
        onClick={() => void stop()}
      >
        {idle ? "Stop" : "Disconnect"}
      </RowButton>
    </li>
  )
}

export function ShellsList({ workspaceId, userId, emptyText = "No SSH sandboxes are running." }: { workspaceId?: ID; userId?: ID; emptyText?: string }) {
  const db = useDb()
  const shells = db.shells.filter((s) => (!workspaceId || s.workspaceId === workspaceId) && (!userId || s.userId === userId))
  if (shells.length === 0) return <EmptyState icon={<SquareTerminalIcon />} title={emptyText} />
  return (
    <ul className="divide-y rounded-xl border bg-card">
      {shells.map((s) => (
        <ShellRow key={`${s.workspaceId}/${s.userId}`} shell={s} showWorkspace={!workspaceId} />
      ))}
    </ul>
  )
}

function HomeRow({ w, userId, size }: { w: Workspace; userId: ID; size: number | null | undefined }) {
  const db = useDb()
  const me = useMe()
  const [, run] = useBusy()
  const self = userId === me.id
  const name = userName(db, userId)
  const shell = shellOf(db, w.id, userId)
  const connected = !!shell && shell.state !== "idle"

  const reset = () =>
    run(async () => {
      const ok = await confirm({
        title: self ? "Reset your home folder?" : `Reset ${name}'s home folder?`,
        description: (
          <>
            <p>
              Deletes everything in {self ? "your" : "their"} home folder (~) on this workspace: editor extensions, shell history, dotfiles such as
              ~/.gitconfig, and anything else saved there. It starts empty on the next connection. Files in /workspace are not touched.
            </p>
            {connected && <p>{self ? "You are" : `${name} is`} connected over SSH right now and will be disconnected first.</p>}
          </>
        ),
        confirmText: connected ? "Disconnect and reset" : "Reset home folder",
        destructive: true,
      })
      if (ok) toastResult(await resetShellHome(w.id, userId, connected), "Home folder reset")
    })

  return (
    <li className="flex items-center gap-3 px-4 py-3">
      <HomeIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="text-sm font-medium">
          {name} {self && <span className="font-normal text-muted-foreground">(you)</span>}
        </p>
        <p className="text-xs text-muted-foreground">
          {size === undefined ? "Measuring…" : size === null ? "Not created yet. It's made on the first SSH connection." : `${bytes(size)} used`}
        </p>
      </div>
      {size !== null && (
        <Button
          variant="outline"
          size="sm"
          disabled={size === undefined}
          aria-label={`Reset ${self ? "your" : `${name}'s`} home folder`}
          onClick={() => void reset()}
        >
          Reset
        </Button>
      )}
    </li>
  )
}

export function HomesList({ w }: { w: Workspace }) {
  const db = useDb()
  const me = useMe()
  const { data, failure } = useRemote<DiskUsage>(`/api/workspaces/${w.id}/usage`)
  const members = isWorkspaceAdmin(db, me, w) ? workspaceMembers(db, w) : [me.id]
  if (failure)
    return (
      <p role="alert" className="text-[0.8125rem] text-destructive">
        {failure.error}
      </p>
    )
  return (
    <ul className="divide-y rounded-xl border bg-card">
      {members.map((id) => (
        <HomeRow key={id} w={w} userId={id} size={data ? (data.shellHomes.find((h) => h.userId === id)?.bytes ?? null) : undefined} />
      ))}
    </ul>
  )
}

function StaleSignIn({ onDone }: { onDone: () => void }) {
  const navigate = useNavigate()
  const [busy, run] = useBusy()
  const reasonId = React.useId()
  const signOut = () =>
    run(async () => {
      if (toastResult(await logout())) navigate("/login", { state: { from: "/settings/ssh-keys" } })
    })
  return (
    <>
      <DialogHeader className="border-b px-5 py-4">
        <DialogTitle>Sign in again to add a key</DialogTitle>
        <DialogDescription>
          <span id={reasonId}>
            An SSH key gives lasting access to your workspaces, so hortus only adds one within {FRESH_SIGN_IN_MIN} minutes of signing in. This proves it's
            really you. Sign out, sign in again, then add the key.
          </span>
        </DialogDescription>
      </DialogHeader>
      <DialogFooter className="m-0 px-5 py-3">
        <Button type="button" variant="outline" onClick={onDone}>
          Cancel
        </Button>
        <Button type="button" disabled={busy} autoFocus aria-describedby={reasonId} onClick={() => void signOut()}>
          <LogOutIcon /> Sign out and sign in again
        </Button>
      </DialogFooter>
    </>
  )
}

function AddSshKeyForm({ onDone }: { onDone: () => void }) {
  const [stale, setStale] = React.useState(false)
  const [name, setName] = React.useState("")
  const [key, setKey] = React.useState("")
  if (stale) return <StaleSignIn onDone={onDone} />
  return (
    <DialogForm
      title="Add an SSH key"
      description={
        <>
          Paste the <strong>public</strong> half of your key: the contents of a file such as ~/.ssh/id_ed25519.pub. Don't have one? Run{" "}
          <code className="font-mono text-[0.8125rem]">ssh-keygen -t ed25519</code> on your computer.
        </>
      }
      submitLabel="Add key"
      errorTitle="Could not add the key"
      canSubmit={!!key.trim()}
      save={async () => {
        const r = await addSshKey({ name, publicKey: key })
        if (r.ok || r.code !== "reauth_required") return r
        setStale(true)
        return null
      }}
      onSaved={() => {
        toast.success("SSH key added")
        onDone()
      }}
      onCancel={onDone}
    >
      <FieldBlock
        label="Public key"
        htmlFor="sk-key"
        hint="Starts with ssh-ed25519, ecdsa-sha2-… or ssh-rsa (2048 bits or more). A key exported from PuTTYgen works too."
      >
        <Textarea
          id="sk-key"
          value={key}
          onChange={(e) => setKey(e.target.value)}
          rows={4}
          spellCheck={false}
          autoFocus
          className="font-mono text-xs break-all"
          placeholder="ssh-ed25519 AAAAC3Nza… you@laptop"
        />
      </FieldBlock>
      <FieldBlock
        label="Name"
        htmlFor="sk-name"
        hint="Helps you recognise the key later, for example the computer it's on. Leave empty to use the comment at the end of the key."
      >
        <Input id="sk-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Work laptop" maxLength={64} />
      </FieldBlock>
    </DialogForm>
  )
}

function KeyRow({ k, owner }: { k: SshKey; owner: string | null }) {
  const db = useDb()
  const [, run] = useBusy()
  const rowAction = useRowAction()
  const inUse = db.shells.filter((s) => s.keyIds.includes(k.id)).length

  const remove = () =>
    run(async () => {
      const ok = await confirm({
        title: `Delete SSH key “${k.name}”?`,
        description: (
          <>
            <p>{owner ? `${owner} can` : "You can"} no longer connect with this key.</p>
            {inUse > 0 && (
              <p>
                {inUse === 1
                  ? "An SSH sandbox that was connected to with this key is still running. It is stopped"
                  : `${inUse} SSH sandboxes that were connected to with this key are still running. They are stopped`}
                , closing every connection to {inUse === 1 ? "it" : "them"}, even ones made with another key, and programs running there stop.
              </p>
            )}
          </>
        ),
        confirmText: "Delete key",
        destructive: true,
      })
      if (ok) toastResult(await deleteSshKey(k.id), "SSH key deleted")
    })

  return (
    <li className="flex items-center gap-3 px-4 py-3">
      <KeyRoundIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
      <div className="min-w-0 flex-1">
        <p className="flex flex-wrap items-center gap-1.5 text-sm font-medium">
          <span className="min-w-0 break-all">{k.name}</span> <Pill>{KEY_TYPE_LABEL[k.type] ?? k.type}</Pill>
        </p>
        <p className="font-mono text-xs break-all text-muted-foreground">{k.fingerprint}</p>
        <p className="text-xs text-muted-foreground">
          Added <span title={fullTime(k.created)}>{relTime(k.created)}</span> ·{" "}
          {k.lastUse ? <span title={fullTime(k.lastUse)}>last used {relTime(k.lastUse)}</span> : "never used"}
        </p>
      </div>
      <IconBtn {...rowAction} label={`Delete ${k.name}`} onClick={() => void remove()}>
        <Trash2Icon />
      </IconBtn>
    </li>
  )
}

export function SshKeysList({ userId, asAdmin = false }: { userId: ID; asAdmin?: boolean }) {
  const db = useDb()
  const [adding, setAdding] = React.useState(false)
  const keys = db.sshKeys.filter((k) => k.userId === userId)
  const owner = asAdmin ? userName(db, userId) : null
  return (
    <>
      {!asAdmin && (
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <p className="text-[0.8125rem] text-muted-foreground">
            {keys.length} of {MAX_SSH_KEYS} keys
          </p>
          <Button variant="outline" onClick={() => setAdding(true)} disabled={keys.length >= MAX_SSH_KEYS}>
            <PlusIcon /> Add SSH key
          </Button>
        </div>
      )}
      {keys.length === 0 ? (
        <EmptyState
          icon={<KeyRoundIcon />}
          title={owner ? `${owner} has no SSH keys` : "No SSH keys yet"}
          description={owner ? undefined : "Add the public key of each computer you want to connect from."}
        />
      ) : (
        <ul className="divide-y rounded-xl border bg-card">
          {keys.map((k) => (
            <KeyRow key={k.id} k={k} owner={owner} />
          ))}
        </ul>
      )}
      {!asAdmin && (
        <FormDialog className="sm:max-w-lg" open={adding} onOpenChange={setAdding}>
          <AddSshKeyForm onDone={() => setAdding(false)} />
        </FormDialog>
      )}
    </>
  )
}

type Helper = "hortus" | "openssl"
const HELPERS = [
  ["hortus", "The hortus command", "If hortus is installed on your computer."],
  ["openssl", "OpenSSL", "Version 1.1.1 or newer. macOS comes with LibreSSL instead, which may not work."],
] as const
const PROXY_COMMAND = { hortus: hortusProxyCommand, openssl: opensslProxyCommand }

export function useSshRoute({ direct, relay }: SshServer) {
  const id = React.useId()
  const [prefersRelay, setPrefersRelay] = React.useState(false)
  const [helper, setHelper] = React.useState<Helper>("hortus")
  const viaRelay = !!relay && (prefersRelay || !direct)
  const route = viaRelay
    ? { host: relay.host, port: 22, proxyCommand: PROXY_COMMAND[helper](relay.privateAuthority ? "<file>" : null) }
    : { ...direct!, proxyCommand: null }
  const choice = relay && (
    <div className="space-y-3 rounded-xl border bg-card p-4 text-sm">
      {direct ? (
        <div className="flex items-start justify-between gap-4">
          <div>
            <label htmlFor={`${id}-relay`} className="font-medium">
              Connect through the relay
            </label>
            <p id={`${id}-relay-hint`} className="text-[0.8125rem] text-muted-foreground">
              Use this where {direct.host} can't be reached, for example on a network that only allows web pages.
            </p>
          </div>
          <Switch id={`${id}-relay`} checked={prefersRelay} onCheckedChange={setPrefersRelay} aria-describedby={`${id}-relay-hint`} />
        </div>
      ) : (
        <p className="text-[0.8125rem] text-muted-foreground">
          SSH reaches this server through its relay, over the same port as web pages. For that, your SSH client starts a helper command on your computer. The
          relay's operator can't read the connection.
        </p>
      )}
      {viaRelay && (
        <div className="space-y-1.5">
          <p id={`${id}-helper`} className="font-medium">
            Helper command
          </p>
          <RadioCards
            idPrefix={`${id}-helper`}
            aria-labelledby={`${id}-helper`}
            value={helper}
            onChange={setHelper}
            options={HELPERS}
            className="grid gap-2 sm:grid-cols-2"
          />
          {relay.privateAuthority && (
            <p className="text-[0.8125rem] text-muted-foreground">
              This server's certificate comes from a private certificate authority. Ask a System Admin for the authority's certificate file, save it on your
              computer, and put its path in place of <Mono>&lt;file&gt;</Mono> below.
            </p>
          )}
        </div>
      )}
    </div>
  )
  return { route, viaRelay, choice }
}
