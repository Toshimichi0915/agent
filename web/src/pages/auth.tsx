import { FingerprintIcon } from "lucide-react"
import * as React from "react"
import { Link, Navigate, useLocation, useSearchParams } from "react-router"

import { RadioCards } from "@/components/editors"
import { Logo } from "@/components/layout/app-shell"
import { Callout, Mono, toastResult } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Spinner } from "@/components/ui/spinner"
import { useBusy } from "@/hooks/use-busy"
import { authState, enroll, login, loginWithPasskey, logout } from "@/lib/actions"
import { useStore } from "@/lib/store"
import { toast } from "@/lib/toast"

function AuthFrame({ title, subtitle, children, footer }: { title: string; subtitle: string; children: React.ReactNode; footer: React.ReactNode }) {
  return (
    <main className="flex h-svh flex-col items-center overflow-y-auto bg-background px-4 py-10">
      <div className="my-auto w-full max-w-sm">
        <div className="mb-7 flex flex-col items-center text-center">
          <Logo className="mb-4 size-10 rounded-xl [&_svg]:size-5.5" />
          <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
          <p className="mt-1.5 text-sm text-muted-foreground">{subtitle}</p>
        </div>
        {children}
        <div className="mt-6 text-center text-sm text-muted-foreground">{footer}</div>
      </div>
    </main>
  )
}

function ErrorText({ id, children }: { id: string; children: React.ReactNode }) {
  if (!children) return null
  return (
    <p id={id} role="alert" className="text-sm text-destructive">
      {children}
    </p>
  )
}

export function LoginPage() {
  const signedIn = useStore((s) => !!s.snapshot)
  const ended = useStore((s) => s.ended)
  const location = useLocation()
  const [params] = useSearchParams()
  const [username, setUsername] = React.useState("")
  const [password, setPassword] = React.useState("")
  const [error, setError] = React.useState<string | null>(null)
  const [initialized, setInitialized] = React.useState(true)
  const [busy, run] = useBusy()
  const from = (location.state as { from?: string } | null)?.from ?? "/"
  const next = params.get("next")
  const webApp = next?.startsWith("/auth/web?") ? next : null

  const check = React.useCallback(async () => {
    const r = await authState()
    setInitialized(!r.ok || r.value.initialized)
  }, [])
  React.useEffect(() => {
    if (!signedIn) void check()
  }, [signedIn, check])
  React.useEffect(() => {
    if (signedIn && webApp) window.location.replace(webApp)
  }, [signedIn, webApp])

  if (signedIn && webApp)
    return (
      <main className="flex h-svh items-center justify-center gap-2 text-sm text-muted-foreground">
        <Spinner decorative /> <span role="status">Opening the web app…</span>
      </main>
    )
  if (signedIn) return <Navigate to={from} replace />

  const attempt = (signIn: () => ReturnType<typeof login>) =>
    run(async () => {
      setError(null)
      const r = await signIn()
      if (!r.ok) setError(r.error)
    })

  const submit = (e: React.FormEvent) => {
    e.preventDefault()
    if (!username.trim() || !password) return setError("Enter your username and password.")
    void attempt(() => login(username, password))
  }

  return (
    <AuthFrame
      title="Sign in to hortus"
      subtitle={webApp ? "Sign in to open the web app" : "Your team's sandboxed coding agent"}
      footer={
        <>
          Have an invite code?{" "}
          <Link to="/enroll" className="font-medium text-foreground underline underline-offset-4">
            Create your account
          </Link>
        </>
      }
    >
      {initialized ? (
        <form onSubmit={submit} className="space-y-4" noValidate>
          {ended && (
            <div role="status">
              <Callout>You were signed out. Sign in again.</Callout>
            </div>
          )}
          <div className="space-y-1.5">
            <Label htmlFor="login-user">Username</Label>
            <Input
              id="login-user"
              className="h-10"
              autoComplete="username webauthn"
              autoCapitalize="none"
              spellCheck={false}
              autoFocus
              value={username}
              onChange={(e) => (setUsername(e.target.value), setError(null))}
              aria-invalid={!!error}
              aria-describedby={error ? "login-error" : undefined}
              required
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="login-pass">Password</Label>
            <Input
              id="login-pass"
              className="h-10"
              type="password"
              autoComplete="current-password"
              value={password}
              onChange={(e) => (setPassword(e.target.value), setError(null))}
              aria-invalid={!!error}
              aria-describedby={error ? "login-error" : undefined}
              required
            />
          </div>
          <ErrorText id="login-error">{error}</ErrorText>
          <Button type="submit" size="lg" className="h-10 w-full" disabled={busy}>
            Sign in
          </Button>
          <div className="flex items-center gap-3 text-xs text-muted-foreground" role="separator">
            <span className="h-px flex-1 bg-border" /> or <span className="h-px flex-1 bg-border" />
          </div>
          <Button type="button" variant="outline" size="lg" className="h-10 w-full" disabled={busy} onClick={() => void attempt(loginWithPasskey)}>
            <FingerprintIcon /> Sign in with a passkey
          </Button>
        </form>
      ) : (
        <Callout
          tone="amber"
          title="hortus isn't set up yet"
          action={
            <Button size="sm" variant="outline" onClick={() => void check()}>
              Check again
            </Button>
          }
        >
          No account exists on this server. An operator must create the first System Admin by running <Mono>hortus init</Mono> on the server. After that you can
          sign in here.
        </Callout>
      )}
    </AuthFrame>
  )
}

type EnrollField = "code" | "user" | "pass" | "pass2"

const enrollField = (message: string): EnrollField | undefined =>
  /invite/i.test(message) ? "code" : /username/i.test(message) ? "user" : /password/i.test(message) ? "pass" : undefined

export function EnrollPage() {
  const me = useStore((s) => s.snapshot?.me.username)
  const [params] = useSearchParams()
  const [code, setCode] = React.useState(params.get("code") ?? "")
  const [username, setUsername] = React.useState("")
  const [method, setMethod] = React.useState<"password" | "passkey">("password")
  const [password, setPassword] = React.useState("")
  const [confirmPw, setConfirmPw] = React.useState("")
  const [error, setError] = React.useState<{ text: string; field?: EnrollField } | null>(null)
  const [busy, run] = useBusy()
  const [leaving, leave] = useBusy()
  if (me && busy) return <Navigate to="/" replace />
  if (me)
    return (
      <AuthFrame
        title="You're already signed in"
        subtitle="An invite creates a new account"
        footer={
          <Link to="/" className="font-medium text-foreground underline underline-offset-4">
            Stay signed in and go back to hortus
          </Link>
        }
      >
        <div className="space-y-4">
          <Callout>
            You're signed in as <span className="font-medium">{me}</span>. Sign out to use this invite.
          </Callout>
          <Button size="lg" className="h-10 w-full" disabled={leaving} onClick={() => void leave(async () => toastResult(await logout()))}>
            Sign out and continue
          </Button>
        </div>
      </AuthFrame>
    )

  const submit = (e: React.FormEvent) => {
    e.preventDefault()
    if (method === "password" && password !== confirmPw) return setError({ text: "The two passwords don't match.", field: "pass2" })
    void run(async () => {
      const r = await enroll(code, username, method === "password" ? password : undefined)
      if (!r.ok) return setError({ text: r.error, field: enrollField(r.error) })
      toast.success("Welcome to hortus")
    })
  }
  const field = (name: EnrollField, hint?: string) => ({
    "aria-invalid": error?.field === name,
    "aria-describedby": [hint, error?.field === name && "enroll-error"].filter(Boolean).join(" ") || undefined,
  })

  return (
    <AuthFrame
      title="Create your account"
      subtitle="Use the one-time invite code a System Admin sent you"
      footer={
        <>
          Already have an account?{" "}
          <Link to="/login" className="font-medium text-foreground underline underline-offset-4">
            Sign in
          </Link>
        </>
      }
    >
      <form onSubmit={submit} className="space-y-4" noValidate>
        <div className="space-y-1.5">
          <Label htmlFor="enroll-code">Invite code</Label>
          <Input
            id="enroll-code"
            className="h-10 font-mono"
            autoComplete="one-time-code"
            spellCheck={false}
            autoFocus
            value={code}
            onChange={(e) => (setCode(e.target.value), setError(null))}
            placeholder="xxxxxxxx-xxxxxxxx-xxxxxxxx"
            required
            {...field("code")}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="enroll-user">Username</Label>
          <Input
            id="enroll-user"
            className="h-10"
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            value={username}
            onChange={(e) => (setUsername(e.target.value), setError(null))}
            required
            {...field("user", "enroll-user-hint")}
          />
          <p id="enroll-user-hint" className="text-xs text-muted-foreground">
            2 to 32 lowercase letters, digits, - or _. It can't be changed later.
          </p>
        </div>
        <div className="space-y-2">
          <p id="enroll-method" className="text-sm font-medium">
            Sign-in method
          </p>
          <RadioCards
            idPrefix="enroll-method"
            aria-labelledby="enroll-method"
            className="grid-cols-2"
            value={method}
            onChange={(v) => (setMethod(v), setError(null))}
            options={[
              ["password", "Use a password"],
              ["passkey", "Use a passkey"],
            ]}
          />
        </div>
        {method === "password" ? (
          <>
            <div className="space-y-1.5">
              <Label htmlFor="enroll-pass">Password</Label>
              <Input
                id="enroll-pass"
                className="h-10"
                type="password"
                autoComplete="new-password"
                value={password}
                onChange={(e) => (setPassword(e.target.value), setError(null))}
                required
                {...field("pass", "enroll-pass-hint")}
              />
              <p id="enroll-pass-hint" className="text-xs text-muted-foreground">
                At least 12 characters.
              </p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="enroll-pass2">Confirm password</Label>
              <Input
                id="enroll-pass2"
                className="h-10"
                type="password"
                autoComplete="new-password"
                value={confirmPw}
                onChange={(e) => (setConfirmPw(e.target.value), setError(null))}
                required
                {...field("pass2")}
              />
            </div>
          </>
        ) : (
          <p className="rounded-lg bg-muted/60 px-3 py-2.5 text-[0.8125rem] text-muted-foreground">
            Your browser will ask you to create a passkey with your fingerprint, face or security key. You can add a password later in Settings.
          </p>
        )}
        <ErrorText id="enroll-error">{error?.text}</ErrorText>
        <Button type="submit" size="lg" className="h-10 w-full" disabled={busy}>
          Create account
        </Button>
      </form>
    </AuthFrame>
  )
}
