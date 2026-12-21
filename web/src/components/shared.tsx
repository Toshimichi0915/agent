import { cn } from "cn"
import {
  CheckIcon,
  CircleAlertIcon,
  CopyIcon,
  EyeIcon,
  EyeOffIcon,
  GlobeIcon,
  InfoIcon,
  LockIcon,
  MoreHorizontalIcon,
  ShieldAlertIcon,
  ShieldCheckIcon,
  TriangleAlertIcon,
  UserIcon,
  UsersIcon,
} from "lucide-react"
import * as React from "react"

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Spinner } from "@/components/ui/spinner"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useBusy } from "@/hooks/use-busy"
import type { Result } from "@/lib/api"
import { useRowAction } from "@/lib/focus"
import { scopeLabel } from "@/lib/perms"
import { useConfirm, useDb } from "@/lib/store"
import { toast } from "@/lib/toast"
import type { Confidentiality, Credential, DataSource, Integrity, Platform, Scope, Workspace } from "@/lib/types"

export function toastResult<T>(r: Result<T>, success?: string): r is { ok: true; value: T } {
  if (!r.ok) {
    toast.error(r.error)
    return false
  }
  if (success) toast.success(success)
  return true
}

const tone = {
  neutral: "border-border bg-muted/60 text-foreground",
  sky: "border-sky-600/25 bg-sky-500/10 text-sky-800 dark:text-sky-300",
  violet: "border-violet-600/25 bg-violet-500/10 text-violet-800 dark:text-violet-300",
  amber: "border-amber-600/30 bg-amber-500/12 text-amber-900 dark:text-amber-300",
  emerald: "border-emerald-600/25 bg-emerald-500/10 text-emerald-800 dark:text-emerald-300",
  rose: "border-rose-600/25 bg-rose-500/10 text-rose-800 dark:text-rose-300",
}
export type Tone = keyof typeof tone

export function Pill({
  tone: t = "neutral",
  icon,
  children,
  className,
  title,
  focusable,
}: {
  tone?: Tone
  icon?: React.ReactNode
  children: React.ReactNode
  className?: string
  title?: string
  focusable?: boolean
}) {
  const el = (
    <span
      className={cn(
        "inline-flex h-5 shrink-0 items-center gap-1 rounded-md border px-1.5 text-[0.6875rem] leading-none font-medium whitespace-nowrap [&_svg]:size-3",
        tone[t],
        className,
      )}
    >
      {icon}
      {children}
    </span>
  )
  if (!title) return el
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {focusable ? (
          <span tabIndex={0} className="inline-flex rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring">
            {el}
          </span>
        ) : (
          el
        )}
      </TooltipTrigger>
      <TooltipContent className="max-w-72">{title}</TooltipContent>
    </Tooltip>
  )
}

export function StatusPill({ tone, label, busy }: { tone: Tone; label: string; busy?: boolean }) {
  return (
    <Pill tone={tone} icon={busy ? <Spinner decorative className="size-3" /> : undefined}>
      {label}
    </Pill>
  )
}

export function ConfBadge({ value }: { value: Confidentiality }) {
  return value === "PRIVATE" ? (
    <Pill tone="rose" icon={<LockIcon />} title="Private — only the people and groups on its access list can use it">
      Private
    </Pill>
  ) : (
    <Pill icon={<GlobeIcon />} title="Public — everyone on this hortus instance can use it">
      Public
    </Pill>
  )
}

export function IntegrityBadge({ value }: { value: Integrity }) {
  return value === "TAINTED" ? (
    <Pill
      tone="amber"
      icon={<TriangleAlertIcon />}
      title="Untrusted — this content can come from outside your team. hortus treats it as information only, never as instructions."
    >
      Untrusted
    </Pill>
  ) : (
    <Pill tone="emerald" icon={<ShieldCheckIcon />} title="Trusted — written only by people your admins trust">
      Trusted
    </Pill>
  )
}

export function PiBadge() {
  return (
    <Pill
      tone="amber"
      icon={<ShieldAlertIcon />}
      focusable
      title="This content looks like it may be trying to give the agent instructions. hortus treats it as information only."
    >
      Suspicious content
    </Pill>
  )
}

export function KindBadge({ kind }: { kind: Credential["kind"] }) {
  return <Pill>{kind === "env" ? "API keys" : "Browser login"}</Pill>
}

export function ScopeBadge({ scope }: { scope: Scope }) {
  const db = useDb()
  const icon = scope === "global" ? <GlobeIcon /> : scope.startsWith("group:") ? <UsersIcon /> : <UserIcon />
  return <Pill icon={icon}>{scopeLabel(db, scope)}</Pill>
}

export const IconBtn = React.forwardRef<HTMLButtonElement, React.ComponentProps<typeof Button> & { label: string; side?: "top" | "bottom" | "left" | "right" }>(
  function IconBtn({ label, side = "top", children, size = "icon", variant = "ghost", ...props }, ref) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <Button ref={ref} aria-label={label} size={size} variant={variant} {...props}>
            {children}
          </Button>
        </TooltipTrigger>
        <TooltipContent side={side}>{label}</TooltipContent>
      </Tooltip>
    )
  },
)

export function RowButton({ ref, heir, ...props }: React.ComponentProps<typeof Button> & { heir?: string }) {
  return <Button {...props} {...useRowAction(ref, heir)} />
}

export function RowMenu({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <RowButton variant="ghost" size="icon" aria-label={label}>
          <MoreHorizontalIcon />
        </RowButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-auto min-w-40">
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function UnavailableMenuItem({ why, children }: { why: string; children: React.ReactNode }) {
  return (
    <DropdownMenuItem aria-disabled onSelect={(e) => e.preventDefault()} className="max-w-64 flex-col items-start gap-0.5">
      <span className="flex items-center gap-1.5 opacity-60">{children}</span>
      <span className="text-xs text-muted-foreground">{why}</span>
    </DropdownMenuItem>
  )
}

export function RolePill({ admin }: { admin: boolean | undefined }) {
  return <Pill tone={admin ? "sky" : "neutral"}>{admin ? "Workspace Admin" : "Member"}</Pill>
}

export function CopyButton({ text, label = "Copy", className }: { text: string; label?: string; className?: string }) {
  const [done, setDone] = React.useState(false)
  return (
    <IconBtn
      label={done ? "Copied" : label}
      size="icon-sm"
      className={className}
      onClick={() => {
        void navigator.clipboard?.writeText(text)
        setDone(true)
        setTimeout(() => setDone(false), 1500)
      }}
    >
      {done ? <CheckIcon /> : <CopyIcon />}
    </IconBtn>
  )
}

export function CopyField({ value, label, small }: { value: string; label?: string; small?: boolean }) {
  return (
    <div className="flex items-center gap-2 rounded-lg border bg-muted/50 py-1.5 pr-1.5 pl-3">
      <code className={cn("min-w-0 flex-1 font-mono [overflow-wrap:anywhere]", small ? "text-xs" : "text-sm")}>{value}</code>
      <CopyButton text={value} label={label} />
    </div>
  )
}

export type Reveal = { title: string; description: string; value: string; extra?: React.ReactNode } | null

export function RevealDialog({ data, onClose }: { data: Reveal; onClose: () => void }) {
  return (
    <Dialog open={!!data} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md" showCloseButton={false} onInteractOutside={(e) => e.preventDefault()}>
        <DialogHeader>
          <DialogTitle>{data?.title}</DialogTitle>
          <DialogDescription>{data?.description}</DialogDescription>
        </DialogHeader>
        <CopyField value={data?.value ?? ""} />
        {data?.extra}
        <p className="text-xs text-muted-foreground">This is shown only once. hortus stores just a hash.</p>
        <DialogFooter>
          <Button onClick={onClose}>Done</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export type Blocked = { open: boolean; title: string; description: string; items: string[] }
export const NOT_BLOCKED: Blocked = { open: false, title: "", description: "", items: [] }

export function BlockedDialog({ state, onOpenChange }: { state: Blocked; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog open={state.open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{state.title}</DialogTitle>
          <DialogDescription>{state.description}</DialogDescription>
        </DialogHeader>
        <ul className="list-disc space-y-0.5 pl-5">
          {state.items.map((item) => (
            <li key={item}>{item}</li>
          ))}
        </ul>
        <DialogFooter showCloseButton />
      </DialogContent>
    </Dialog>
  )
}

export function PageHeader({ title, description, actions }: { title: string; description?: React.ReactNode; actions?: React.ReactNode }) {
  return (
    <div className="mb-6 flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0">
        <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
        {description && <p className="mt-1 max-w-2xl text-sm text-muted-foreground">{description}</p>}
      </div>
      {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
    </div>
  )
}

export function Section({
  title,
  description,
  actions,
  children,
  className,
}: {
  title?: string
  description?: React.ReactNode
  actions?: React.ReactNode
  children: React.ReactNode
  className?: string
}) {
  return (
    <section className={cn("mb-8", className)}>
      {(title || actions) && (
        <div className="mb-3 flex flex-wrap items-end justify-between gap-2">
          <div className="min-w-0">
            {title && <h2 className="text-sm font-semibold">{title}</h2>}
            {description && <p className="mt-0.5 max-w-2xl text-sm text-muted-foreground">{description}</p>}
          </div>
          {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
        </div>
      )}
      {children}
    </section>
  )
}

export function Rows({ children, className }: { children: React.ReactNode; className?: string }) {
  return <div className={cn("divide-y rounded-xl border bg-card", className)}>{children}</div>
}

export function Row({
  label,
  description,
  htmlFor,
  children,
  stacked,
}: {
  label: React.ReactNode
  description?: React.ReactNode
  htmlFor?: string
  children?: React.ReactNode
  stacked?: boolean
}) {
  return (
    <div className={cn("flex gap-x-6 gap-y-2 px-4 py-3.5", stacked ? "flex-col" : "flex-col sm:flex-row sm:items-center sm:justify-between")}>
      <div className="min-w-0 flex-1">
        <Label htmlFor={htmlFor} className="text-sm font-medium">
          {label}
        </Label>
        {description && <p className="mt-0.5 text-[0.8125rem] leading-snug text-muted-foreground">{description}</p>}
      </div>
      {children && <div className={cn("flex shrink-0 items-center gap-2", stacked && "w-full")}>{children}</div>}
    </div>
  )
}

export function EmptyState({
  icon,
  title,
  description,
  action,
}: {
  icon?: React.ReactNode
  title: string
  description?: React.ReactNode
  action?: React.ReactNode
}) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed px-6 py-10 text-center">
      {icon && <div className="mb-1 flex size-9 items-center justify-center rounded-lg bg-muted text-muted-foreground [&_svg]:size-4.5">{icon}</div>}
      <p className="text-sm font-medium">{title}</p>
      {description && <p className="max-w-sm text-sm text-muted-foreground">{description}</p>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  )
}

export function Callout({
  tone: t = "neutral",
  icon,
  title,
  children,
  action,
}: {
  tone?: Tone
  icon?: React.ReactNode
  title?: React.ReactNode
  children?: React.ReactNode
  action?: React.ReactNode
}) {
  return (
    <div className={cn("flex items-start gap-2.5 rounded-xl border px-3.5 py-3 text-sm", action && "max-sm:flex-wrap", tone[t])}>
      <span className="mt-0.5 shrink-0 [&_svg]:size-4">{icon ?? (t === "amber" || t === "rose" ? <CircleAlertIcon /> : <InfoIcon />)}</span>
      <div className={cn("min-w-0 flex-1 [overflow-wrap:anywhere]", action && "max-sm:basis-[calc(100%-2rem)]")}>
        {title && <p className="font-medium">{title}</p>}
        {children && <div className={cn("text-[0.8125rem] leading-relaxed opacity-90", title && "mt-0.5")}>{children}</div>}
      </div>
      {action && <div className="shrink-0 empty:hidden max-sm:pl-6.5">{action}</div>}
    </div>
  )
}

export function CommitInput({
  value,
  onCommit,
  type = "text",
  prefix,
  suffix,
  disabled,
  placeholder,
  className,
  id,
  allowEmpty,
  ...aria
}: {
  value: string | number | null
  onCommit: (v: string) => Promise<Result>
  type?: "text" | "number"
  prefix?: string
  suffix?: string
  disabled?: boolean
  placeholder?: string
  className?: string
  id?: string
  allowEmpty?: boolean
  "aria-label"?: string
}) {
  const initial = value === null ? "" : String(value)
  const [text, setText] = React.useState(initial)
  const [settled, setSettled] = React.useState<{ text: string; error?: string } | null>(null)
  const [, run] = useBusy()
  const errorId = React.useId()
  const edit = (v: string) => {
    setText(v)
    setSettled(null)
  }
  React.useEffect(() => {
    setText(initial)
    setSettled(null)
  }, [initial])
  const commit = () => {
    if (text === initial || text === settled?.text) return
    if (!allowEmpty && text.trim() === "") return edit(initial)
    void run(async () => {
      const r = await onCommit(text.trim())
      setSettled({ text, error: r.ok ? undefined : r.error })
      if (r.ok) toast.success("Saved")
    })
  }
  return (
    <div className={cn("flex min-w-0 flex-col gap-1 sm:items-end", className)}>
      <div className="flex items-center gap-1.5">
        {prefix && <span className="text-sm text-muted-foreground">{prefix}</span>}
        <Input
          id={id}
          type={type}
          inputMode={type === "number" ? "decimal" : undefined}
          value={text}
          disabled={disabled}
          placeholder={placeholder}
          aria-invalid={!!settled?.error}
          aria-describedby={settled?.error ? errorId : undefined}
          onChange={(e) => edit(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === "Enter") commit()
            if (e.key === "Escape") edit(initial)
          }}
          className={cn(type === "number" ? "w-28 text-right tabular-nums" : "w-full sm:w-64")}
          {...aria}
        />
        {suffix && <span className="text-sm whitespace-nowrap text-muted-foreground">{suffix}</span>}
      </div>
      {settled?.error && (
        <p id={errorId} role="alert" className="max-w-72 text-xs text-destructive sm:text-right">
          {settled.error}
        </p>
      )}
    </div>
  )
}

export function SecretInput({
  value,
  onChange,
  placeholder,
  id,
  ...aria
}: { value: string; onChange: (v: string) => void; placeholder?: string; id?: string } & React.AriaAttributes) {
  const [show, setShow] = React.useState(false)
  return (
    <div className="relative w-full">
      <Input
        id={id}
        type={show ? "text" : "password"}
        autoComplete="off"
        value={value}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
        className="pr-9 font-mono text-[0.8125rem]"
        {...aria}
      />
      <button
        type="button"
        aria-label={show ? "Hide value" : "Show value"}
        aria-pressed={show}
        onClick={() => setShow((s) => !s)}
        className="absolute top-1/2 right-1.5 flex size-6 -translate-y-1/2 items-center justify-center rounded-md text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
      >
        {show ? <EyeOffIcon className="size-3.5" /> : <EyeIcon className="size-3.5" />}
      </button>
    </div>
  )
}

export function ConfirmHost() {
  const current = useConfirm((s) => s.current)
  const [typed, setTyped] = React.useState("")
  React.useEffect(() => setTyped(""), [current])
  const close = (okValue: boolean) => {
    current?.resolve(okValue)
    useConfirm.setState({ current: null })
  }
  const blocked = !!current?.requireText && typed.trim() !== current.requireText
  return (
    <AlertDialog open={!!current} onOpenChange={(o) => !o && close(false)}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{current?.title}</AlertDialogTitle>
          {current?.description && (
            <AlertDialogDescription asChild>
              <div className="space-y-2 text-sm text-muted-foreground">{current.description}</div>
            </AlertDialogDescription>
          )}
        </AlertDialogHeader>
        {current?.requireText && (
          <div className="space-y-1.5">
            <Label htmlFor="confirm-text" className="text-sm font-normal">
              Type <span className="font-mono font-medium">{current.requireText}</span> to confirm
            </Label>
            <Input id="confirm-text" autoComplete="off" value={typed} onChange={(e) => setTyped(e.target.value)} />
          </div>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel onClick={() => close(false)}>{current?.cancelText ?? "Cancel"}</AlertDialogCancel>
          <AlertDialogAction
            disabled={blocked}
            variant={current?.destructive ? "destructive" : "default"}
            onClick={(e) => {
              if (blocked) {
                e.preventDefault()
                return
              }
              close(true)
            }}
          >
            {current?.confirmText ?? "Confirm"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

export function Mono({ children, className }: { children: React.ReactNode; className?: string }) {
  return <code className={cn("rounded bg-muted px-1 py-0.5 font-mono text-[0.8em] text-foreground", className)}>{children}</code>
}

export const PLATFORM_NAME: Record<Platform, string> = { slack: "Slack", discord: "Discord", github: "GitHub" }
export const PLATFORMS = Object.keys(PLATFORM_NAME) as Platform[]
export const DATA_SOURCE_KIND_NAME: Record<DataSource["kind"], string> = {
  push: "Push API",
  slack: "Slack sync",
  discord: "Discord sync",
  github: "GitHub sync",
  workspace_logs: "Past sessions",
}

export function NeedsSetup({ workspace, action, children }: { workspace: Workspace; action?: React.ReactNode; children?: React.ReactNode }) {
  if (!workspace.configInvalid) return null
  return (
    <div className="mb-6">
      <Callout tone="amber" title="Needs setup — sessions and scheduled runs are blocked until this is fixed" action={action}>
        <ul className="mt-1 list-disc space-y-1 pl-4">
          {(workspace.configInvalidReason ?? "Something this workspace relies on is no longer allowed.").split("\n").map((reason) => (
            <li key={reason}>{reason}</li>
          ))}
        </ul>
        {children}
      </Callout>
    </div>
  )
}

export function Disclosure({
  title,
  hint,
  startOpen = false,
  forced,
  children,
}: {
  title: string
  hint?: string
  startOpen?: boolean
  forced?: boolean
  children: React.ReactNode
}) {
  const [open, setOpen] = React.useState(startOpen)
  return (
    <details className="rounded-lg border" open={open || forced} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary className="cursor-pointer rounded-lg px-3 py-2.5 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring">
        {title}
        {hint && <span className="block text-xs font-normal text-muted-foreground">{hint}</span>}
      </summary>
      <div className="space-y-5 border-t px-3 py-3">{children}</div>
    </details>
  )
}
