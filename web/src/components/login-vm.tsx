import { CookieIcon, RefreshCwIcon } from "lucide-react"
import * as React from "react"

import { AccessFields, DialogForm, FieldBlock, FormDialog, StringListEditor, type Pending } from "@/components/editors"
import { Callout } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Spinner } from "@/components/ui/spinner"
import { useLeave } from "@/hooks/use-leave"
import { coarsePointer } from "@/hooks/use-mobile"
import { closeLoginVm, previewLoginVm, saveLoginVm, startLoginVm } from "@/lib/actions"
import type { Result } from "@/lib/api"
import { focusSibling } from "@/lib/focus"
import { plural } from "@/lib/format"
import { scopeLabel } from "@/lib/perms"
import { confirm, useDb } from "@/lib/store"
import { toast } from "@/lib/toast"
import type { Confidentiality, Credential, ID, LoginVmBody, LoginVmPreview, Principal, Scope, StorageDomain } from "@/lib/types"

const VncScreen = React.lazy(() => import("@/components/vnc-screen"))

const insideScreen = (target: EventTarget | null) => target instanceof Element && !!target.closest("[data-vnc-screen]")
type LoginTarget = { scope: Scope; credential: Credential | null; workspaceId: ID | null }
type Vm = { id: ID; expiresAt: string }

const INTRO =
  "A private, temporary browser opens on the hortus server. Sign in there yourself: your password and any codes go straight to the site and are never shown to the agent. Only the resulting sign-in data for the sites you choose is saved."
const saved = (d: StorageDomain) =>
  `${plural(d.cookies, "cookie")}${d.origins ? ` and stored data for ${plural(d.origins, "page address", "page addresses")}` : ""}`

const RETRY_FOR_MS = 30_000
const released = new Set<ID>()
let releasedAt = 0
let earlier: Promise<unknown> = Promise.resolve()
let opening = 0

function release(id: ID) {
  released.add(id)
  releasedAt = Date.now()
  return closeLoginVm(id)
}

async function open(body: LoginVmBody, wanted: () => boolean): Promise<Result<Vm>> {
  opening += 1
  try {
    await earlier
    for (;;) {
      if (!wanted()) return { ok: false, error: "Cancelled" }
      const r = await startLoginVm(body)
      if (r.ok && !wanted()) await release(r.value.id)
      if (r.ok || r.code !== "conflict" || Date.now() - releasedAt > RETRY_FOR_MS) return r
      await new Promise((resolve) => setTimeout(resolve, 2000))
    }
  } finally {
    opening -= 1
  }
}

function useSecondsLeft(until: string): number {
  const [now, setNow] = React.useState(() => Date.now())
  React.useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  return Math.max(0, Math.round((Date.parse(until) - now) / 1000))
}

function Start({ target, onStarted, onCancel }: { target: LoginTarget; onStarted: (vm: Vm) => void; onCancel: () => void }) {
  const db = useDb()
  const [url, setUrl] = React.useState(target.credential?.targetDomains[0] ? `https://${target.credential.targetDomains[0]}` : "")
  const [starting, setStarting] = React.useState(false)
  const mounted = useLeave(() => {})
  return (
    <DialogForm
      title={target.credential ? `Sign in again for ${target.credential.name}` : "Capture a browser sign-in"}
      description={INTRO}
      submitLabel="Open sign-in browser"
      canSubmit={!starting}
      errorTitle="Could not open the browser"
      save={async () => {
        setStarting(true)
        const attempt = open(
          { targetScope: target.scope, targetCredentialId: target.credential?.id ?? null, workspaceId: target.workspaceId, startUrl: url.trim() || undefined },
          () => mounted.current,
        )
        earlier = attempt
        const r = await attempt
        setStarting(false)
        return r
      }}
      onSaved={onStarted}
      onCancel={onCancel}
    >
      <FieldBlock
        label="Page to open first (optional)"
        htmlFor="login-url"
        hint="The full address of the sign-in page, starting with https://. You can also type it in the browser afterwards."
      >
        <Input id="login-url" type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://grafana.acme.dev/login" autoFocus />
      </FieldBlock>
      {opening === 0 && db.loginVms.some((vm) => !released.has(vm.id)) && (
        <Callout tone="amber" title="You already have a sign-in browser open">
          You can have one at a time. Opening a new one closes the other, and a sign-in in it that was not saved is lost.
        </Callout>
      )}
      {starting && (
        <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
          <Spinner decorative className="size-4" /> Starting the browser. This takes a few seconds…
        </p>
      )}
    </DialogForm>
  )
}

function Capture({
  target,
  vm,
  onLive,
  onDone,
  onCancel,
}: {
  target: LoginTarget
  vm: Vm
  onLive: (live: boolean) => void
  onDone: () => void
  onCancel: () => void
}) {
  const db = useDb()
  const c = target.credential
  const [domains, setDomains] = React.useState(c?.targetDomains ?? [])
  const [name, setName] = React.useState("")
  const [description, setDescription] = React.useState("")
  const [confidentiality, setConfidentiality] = React.useState<Confidentiality>("PRIVATE")
  const [acl, setAcl] = React.useState<Principal[]>([])
  const [preview, setPreview] = React.useState<LoginVmPreview | null>(null)
  const [previewError, setPreviewError] = React.useState<string | null>(null)
  const [checking, setChecking] = React.useState(false)
  const [closed, setClosed] = React.useState(false)
  const sites = React.useRef<Pending<string>>(null)
  const afterScreen = React.useRef<HTMLDivElement>(null)
  const kept = React.useRef(false)
  const left = useSecondsLeft(vm.expiresAt)
  const gone = closed || left === 0 || !db.loginVms.some((x) => x.id === vm.id)
  const replaced = left > 0 && db.loginVms.some((x) => x.id !== vm.id)

  useLeave(() => {
    if (!kept.current) void release(vm.id)
  })

  React.useEffect(() => {
    onLive(!gone)
    return () => onLive(false)
  }, [gone, onLive])

  const check = React.useCallback(
    async (list: string[]) => {
      setChecking(true)
      const r = await previewLoginVm(vm.id, list)
      setChecking(false)
      setPreview(r.ok ? r.value : null)
      setPreviewError(r.ok ? null : r.error)
    },
    [vm.id],
  )
  React.useEffect(() => void check(domains), [check, domains])

  const unlisted = preview?.captured.filter((d) => !domains.some((domain) => d.domain === domain || d.domain.endsWith(`.${domain}`))) ?? []
  return (
    <DialogForm
      title={c ? `Sign in again for ${c.name}` : "Capture a browser sign-in"}
      description={
        gone
          ? "This sign-in browser has closed, so there is nothing to save."
          : `Sign in below, list the sites to keep, then save. The browser closes by itself in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}, and closing this window discards it.`
      }
      submitLabel={c ? "Save new sign-in" : "Save sign-in"}
      canSubmit={!gone && (!!c || !!name.trim())}
      save={() => {
        const targetDomains = sites.current!.flush()
        return targetDomains && saveLoginVm(vm.id, { name: name.trim(), description, targetDomains, confidentiality, acl })
      }}
      onSaved={() => {
        kept.current = true
        toast.success(c ? "Sign-in refreshed" : "Sign-in saved as a credential")
        onDone()
      }}
      onCancel={onCancel}
    >
      {gone ? (
        <Callout tone="amber" title="The sign-in browser has closed">
          {replaced
            ? "You opened another sign-in browser, so this one was closed. You can have one at a time."
            : "Sign-in browsers close after 15 minutes or when access changes."}{" "}
          Nothing was saved. Close this window and start again.
        </Callout>
      ) : (
        <React.Suspense
          fallback={
            <p role="status" className="flex aspect-[16/10] items-center justify-center gap-2 rounded-lg border text-sm text-muted-foreground">
              <Spinner decorative className="size-4" /> Loading the viewer…
            </p>
          }
        >
          <VncScreen id={vm.id} onClosed={() => setClosed(true)} exitTo={afterScreen} />
        </React.Suspense>
      )}
      <div ref={afterScreen} tabIndex={-1} className="space-y-5 outline-none">
        <p className="-mt-2 text-xs text-muted-foreground">
          {coarsePointer()
            ? "Tap “Show keyboard” to type in the screen."
            : "Click the screen or Tab to it to type in it. Press Shift+Esc to move the keyboard back out."}
        </p>
        <FieldBlock
          label="Sites to keep the sign-in for"
          hint="Only sign-in data for these sites and their subdomains is saved. Everything else in the browser is thrown away."
        >
          <StringListEditor ref={sites} label="Site to keep" value={domains} onChange={setDomains} placeholder="grafana.acme.dev" />
        </FieldBlock>
        <div className="rounded-lg border">
          <div className="flex items-center gap-2 border-b px-3 py-2">
            <p className="flex-1 text-xs font-medium text-muted-foreground">What would be saved right now</p>
            <Button type="button" variant="ghost" size="sm" disabled={checking || gone} onClick={() => void check(domains)}>
              <RefreshCwIcon /> Check again
            </Button>
          </div>
          <div role="status" className="px-3 py-2 text-sm">
            {previewError ? (
              <p className="text-destructive">{previewError}</p>
            ) : !preview ? (
              <p className="text-muted-foreground">Checking…</p>
            ) : (
              <>
                {preview.domains.length === 0 && <p className="text-muted-foreground">Add at least one site above.</p>}
                <ul className="space-y-1">
                  {preview.domains.map((d) => (
                    <li key={d.domain} className="flex flex-wrap items-center gap-x-3 gap-y-0.5">
                      <CookieIcon className="size-3.5 text-muted-foreground" aria-hidden />
                      <span className="font-mono text-[0.8125rem]">{d.domain}</span>
                      <span className="ml-auto text-xs text-muted-foreground">{d.cookies + d.origins ? saved(d) : "nothing yet: sign in first"}</span>
                    </li>
                  ))}
                </ul>
                {unlisted.length > 0 && (
                  <div className="mt-2 border-t pt-2">
                    <p className="mb-1 text-xs text-muted-foreground">The browser also has data for these sites. It is not saved unless you add them.</p>
                    <ul className="flex flex-wrap gap-1.5">
                      {unlisted.map((d) => (
                        <li key={d.domain}>
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="font-mono text-xs"
                            onClick={(e) => {
                              focusSibling(e.currentTarget, afterScreen.current)
                              setDomains([...domains, d.domain])
                            }}
                            aria-label={`Add ${d.domain} (${saved(d)})`}
                          >
                            + {d.domain}
                          </Button>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
        {!c && (
          <>
            <div className="grid gap-4 sm:grid-cols-2">
              <FieldBlock label="Credential name" htmlFor="login-name" hint="Letters, digits, - and _. Shown to the agent.">
                <Input
                  id="login-name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="grafana-login"
                  className="font-mono text-[0.8125rem]"
                  autoComplete="off"
                />
              </FieldBlock>
              <FieldBlock label="Owner" htmlFor="login-owner">
                <Input id="login-owner" value={scopeLabel(db, target.scope)} readOnly disabled />
              </FieldBlock>
            </div>
            <FieldBlock label="Description" htmlFor="login-desc" hint="Shown to the agent so it knows when to request this credential.">
              <Input
                id="login-desc"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="Read-only Grafana account for dashboards"
              />
            </FieldBlock>
            {target.scope === "global" && (
              <AccessFields
                idPrefix="login"
                aclHint="Who may use this. It can be enabled on a workspace only if every member of that workspace is listed."
                confidentiality={confidentiality}
                onConfidentiality={setConfidentiality}
                acl={acl}
                onAcl={setAcl}
              />
            )}
          </>
        )}
      </div>
    </DialogForm>
  )
}

function LoginVmForm({ target, onLive, onDone, onCancel }: { target: LoginTarget; onLive: (live: boolean) => void; onDone: () => void; onCancel: () => void }) {
  const [vm, setVm] = React.useState<Vm | null>(null)
  return vm ? (
    <Capture target={target} vm={vm} onLive={onLive} onDone={onDone} onCancel={onCancel} />
  ) : (
    <Start target={target} onStarted={setVm} onCancel={onDone} />
  )
}

export function LoginVmDialog({ target, open, onOpenChange }: { target: LoginTarget; open: boolean; onOpenChange: (open: boolean) => void }) {
  const live = React.useRef(false)
  const setLive = React.useCallback((value: boolean) => {
    live.current = value
  }, [])
  const close = () => onOpenChange(false)
  const cancel = async () => {
    if (
      !live.current ||
      (await confirm({
        title: "Discard this sign-in browser?",
        description: "The browser closes and the sign-in you did in it is not saved.",
        confirmText: "Discard",
        destructive: true,
      }))
    )
      close()
  }
  return (
    <FormDialog
      className="sm:max-w-3xl"
      open={open}
      onOpenChange={(next) => (next ? onOpenChange(true) : void cancel())}
      onEscapeKeyDown={(e) => insideScreen(e.target) && e.preventDefault()}
    >
      <LoginVmForm target={target} onLive={setLive} onDone={close} onCancel={() => void cancel()} />
    </FormDialog>
  )
}
