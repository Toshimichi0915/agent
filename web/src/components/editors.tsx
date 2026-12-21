import { cn } from "cn"
import { CheckIcon, PlusIcon, Trash2Icon, UserIcon, UsersIcon, XIcon } from "lucide-react"
import * as React from "react"

import { Callout, IconBtn, SecretInput } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { Switch } from "@/components/ui/switch"
import { useBusy } from "@/hooks/use-busy"
import type { Result } from "@/lib/api"
import { ACTIONABLE_EVENTS, ALL_EVENTS, EVENT_LABEL, EVENT_TYPES, eventPreset, visibleEvents } from "@/lib/events"
import { principalName } from "@/lib/perms"
import { useDb } from "@/lib/store"
import type { CidrRule, Confidentiality, Integrity, Principal } from "@/lib/types"

const CHIP = "inline-flex h-7 items-center gap-1 rounded-md border bg-muted/60 pr-0.5 text-xs"
const CHIP_REMOVE =
  "flex size-6 items-center justify-center rounded text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"

export function AclEditor({ value, onChange }: { value: Principal[]; onChange: (v: Principal[]) => void }) {
  const db = useDb()
  const has = (p: Principal) => value.some((x) => x.kind === p.kind && x.id === p.id)
  const toggle = (p: Principal) => onChange(has(p) ? value.filter((x) => !(x.kind === p.kind && x.id === p.id)) : [...value, p])
  return (
    <div className="flex min-h-8 flex-wrap items-center gap-1.5">
      {value.length === 0 && <span className="text-sm text-muted-foreground">No one yet</span>}
      {value.map((p) => (
        <span key={`${p.kind}:${p.id}`} className={cn(CHIP, "pl-1.5")}>
          {p.kind === "group" ? <UsersIcon className="size-3" /> : <UserIcon className="size-3" />}
          {principalName(db, p)}
          <button type="button" aria-label={`Remove ${principalName(db, p)}`} onClick={() => toggle(p)} className={CHIP_REMOVE}>
            <XIcon className="size-3" />
          </button>
        </span>
      ))}
      <Popover>
        <PopoverTrigger asChild>
          <Button type="button" variant="outline" size="sm">
            <PlusIcon /> Add people or groups
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start" aria-label="Add people or groups" className="max-h-72 w-64 overflow-y-auto p-2">
          <p className="px-1.5 py-1 text-xs font-medium text-muted-foreground">Groups</p>
          {db.groups.map((g) => (
            <label key={g.id} className="flex cursor-pointer items-center gap-2 rounded-md px-1.5 py-1.5 text-sm hover:bg-muted">
              <Checkbox checked={has({ kind: "group", id: g.id })} onCheckedChange={() => toggle({ kind: "group", id: g.id })} />
              <UsersIcon className="size-3.5 text-muted-foreground" /> {g.name}
              <span className="ml-auto text-xs text-muted-foreground">{g.members.length}</span>
            </label>
          ))}
          <p className="mt-1 px-1.5 py-1 text-xs font-medium text-muted-foreground">Users</p>
          {db.users.map((u) => (
            <label key={u.id} className="flex cursor-pointer items-center gap-2 rounded-md px-1.5 py-1.5 text-sm hover:bg-muted">
              <Checkbox checked={has({ kind: "user", id: u.id })} onCheckedChange={() => toggle({ kind: "user", id: u.id })} />
              <UserIcon className="size-3.5 text-muted-foreground" /> {u.username}
              {u.disabled && <span className="ml-auto text-xs text-muted-foreground">disabled</span>}
            </label>
          ))}
        </PopoverContent>
      </Popover>
    </div>
  )
}

export function RadioCards<T extends string>({
  value,
  onChange,
  options,
  idPrefix,
  ...group
}: {
  value: T
  onChange: (v: T) => void
  options: readonly (readonly [value: T, label: string, description?: string])[]
  idPrefix: string
  className?: string
  disabled?: boolean
  "aria-label"?: string
  "aria-labelledby"?: string
  "aria-describedby"?: string
  "aria-disabled"?: boolean
}) {
  return (
    <RadioGroup value={value} onValueChange={(v) => onChange(v as T)} {...group}>
      {options.map(([v, label, description]) => (
        <label
          key={v}
          htmlFor={`${idPrefix}-${v}`}
          className="flex cursor-pointer items-start gap-2.5 rounded-lg border bg-card p-3 text-sm has-disabled:cursor-not-allowed has-data-[state=checked]:border-foreground/40 has-data-[state=checked]:bg-muted/50"
        >
          <RadioGroupItem id={`${idPrefix}-${v}`} value={v} className="mt-0.5" />
          <span>
            <span className="font-medium">{label}</span>
            {description && <span className="block text-xs text-muted-foreground">{description}</span>}
          </span>
        </label>
      ))}
    </RadioGroup>
  )
}

export function AccessFields({
  idPrefix,
  label = "Who can use it",
  aclHint,
  confidentiality,
  onConfidentiality,
  acl,
  onAcl,
}: {
  idPrefix: string
  label?: string
  aclHint: string
  confidentiality: Confidentiality
  onConfidentiality: (v: Confidentiality) => void
  acl: Principal[]
  onAcl: (v: Principal[]) => void
}) {
  return (
    <>
      <FieldBlock label={label}>
        <RadioCards
          idPrefix={`${idPrefix}-conf`}
          className="sm:grid-cols-2"
          value={confidentiality}
          onChange={onConfidentiality}
          options={[
            ["PRIVATE", "Private", "Only for the people and groups you list"],
            ["PUBLIC", "Public", "Anyone on this hortus instance"],
          ]}
        />
      </FieldBlock>
      {confidentiality === "PRIVATE" && (
        <FieldBlock label="Access list" hint={aclHint}>
          <AclEditor value={acl} onChange={onAcl} />
        </FieldBlock>
      )}
    </>
  )
}

export function IntegrityField({
  idPrefix,
  label,
  value,
  onChange,
  untrusted,
  trusted,
}: {
  idPrefix: string
  label: string
  value: Integrity
  onChange: (v: Integrity) => void
  untrusted: string
  trusted: string
}) {
  return (
    <FieldBlock label={label}>
      <RadioCards
        idPrefix={`${idPrefix}-int`}
        className="sm:grid-cols-2"
        value={value}
        onChange={onChange}
        options={[
          ["TAINTED", "Untrusted (recommended)", untrusted],
          ["CLEAN", "Trusted", trusted],
        ]}
      />
    </FieldBlock>
  )
}

export type KV = { id: number; key: string; value: string; secret: boolean; stored?: boolean }
export const STORED_PLACEHOLDER = "Stored — leave empty to keep"

let rows = 0
export const kv = (row: Partial<Omit<KV, "id">> = {}): KV => ({ key: "", value: "", secret: true, ...row, id: ++rows })

export function KeyValueEditor({
  value,
  onChange,
  keyLabel,
  keyPlaceholder,
  valuePlaceholder,
  addLabel,
}: {
  value: KV[]
  onChange: (v: KV[]) => void
  keyLabel: string
  keyPlaceholder: string
  valuePlaceholder: string
  addLabel: string
}) {
  const set = (id: number, patch: Partial<KV>) => onChange(value.map((row) => (row.id === id ? { ...row, ...patch } : row)))
  const placeholder = (row: KV) => (!row.stored ? valuePlaceholder : row.secret ? STORED_PLACEHOLDER : "Type the value again")
  const retype = (row: KV) => !!row.stored && !row.secret && row.value === ""
  return (
    <div className="space-y-2">
      {value.length > 0 && (
        <div className="hidden grid-cols-[minmax(0,5fr)_minmax(0,7fr)_4.5rem_2rem] gap-2 px-0.5 text-xs font-medium text-muted-foreground sm:grid">
          <span>{keyLabel}</span>
          <span>Value</span>
          <span>Secret</span>
          <span className="sr-only">Remove</span>
        </div>
      )}
      {value.map((row, i) => (
        <div
          key={row.id}
          className="grid grid-cols-1 gap-2 rounded-lg border p-2 sm:grid-cols-[minmax(0,5fr)_minmax(0,7fr)_4.5rem_2rem] sm:items-center sm:rounded-none sm:border-0 sm:p-0"
        >
          <Input
            aria-label={`${keyLabel} ${i + 1}`}
            value={row.key}
            placeholder={keyPlaceholder}
            onChange={(e) => set(row.id, { key: e.target.value, stored: false })}
            className="font-mono text-[0.8125rem]"
            autoComplete="off"
            spellCheck={false}
          />
          {row.secret ? (
            <SecretInput
              aria-label={`Value for ${row.key || `entry ${i + 1}`}`}
              value={row.value}
              placeholder={placeholder(row)}
              onChange={(v) => set(row.id, { value: v })}
            />
          ) : (
            <Input
              aria-label={`Value for ${row.key || `entry ${i + 1}`}`}
              aria-describedby={retype(row) ? `kv-retype-${row.id}` : undefined}
              required={retype(row)}
              value={row.value}
              placeholder={placeholder(row)}
              onChange={(e) => set(row.id, { value: e.target.value })}
              className="font-mono text-[0.8125rem]"
              autoComplete="off"
              spellCheck={false}
            />
          )}
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <Switch
              size="sm"
              checked={row.secret}
              onCheckedChange={(c) => set(row.id, { secret: c })}
              aria-label={`Treat ${row.key || `entry ${i + 1}`} as secret`}
            />
            <span className="sm:hidden">Secret (hidden in output)</span>
          </label>
          <IconBtn label={`Remove ${row.key || `entry ${i + 1}`}`} size="icon-sm" onClick={() => onChange(value.filter((x) => x.id !== row.id))}>
            <Trash2Icon />
          </IconBtn>
          {retype(row) && (
            <p id={`kv-retype-${row.id}`} className="text-xs font-medium text-amber-800 sm:col-span-full dark:text-amber-300">
              Type the value again to make it visible. A stored secret is never shown, so it can't be filled in for you.
            </p>
          )}
        </div>
      ))}
      <Button type="button" variant="outline" size="sm" onClick={() => onChange([...value, kv()])}>
        <PlusIcon /> {addLabel}
      </Button>
    </div>
  )
}

export type Pending<T> = { flush: () => T[] | null }

const onEnter = (add: () => unknown) => (e: React.KeyboardEvent) => {
  if (e.key !== "Enter") return
  e.preventDefault()
  add()
}

function DraftError({ id, error }: { id: string; error: string | null }) {
  if (!error) return null
  return (
    <p id={id} role="alert" className="text-xs text-destructive">
      {error}
    </p>
  )
}

export function StringListEditor({
  value,
  onChange,
  placeholder,
  label,
  ref,
}: {
  value: string[]
  onChange: (v: string[]) => void
  placeholder: string
  label: string
  ref?: React.Ref<Pending<string>>
}) {
  const [draft, setDraft] = React.useState("")
  const [error, setError] = React.useState<string | null>(null)
  const errorId = React.useId()
  const add = () => {
    const v = draft.trim()
    if (!v) return value
    const problem = value.includes(v) ? "Already in the list." : null
    setError(problem)
    if (problem) return null
    const next = [...value, v]
    onChange(next)
    setDraft("")
    return next
  }
  React.useImperativeHandle(ref, () => ({ flush: add }))
  return (
    <div className="w-full space-y-2">
      {value.length > 0 && (
        <ul className="flex flex-wrap gap-1.5">
          {value.map((v) => (
            <li key={v} className={cn(CHIP, "pl-2 font-mono")}>
              {v}
              <button type="button" aria-label={`Remove ${v}`} onClick={() => onChange(value.filter((x) => x !== v))} className={CHIP_REMOVE}>
                <XIcon className="size-3" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="flex gap-2">
        <Input
          aria-label={label}
          aria-invalid={!!error}
          aria-describedby={error ? errorId : undefined}
          value={draft}
          placeholder={placeholder}
          onChange={(e) => (setDraft(e.target.value), setError(null))}
          onKeyDown={onEnter(add)}
          className="max-w-xs font-mono text-[0.8125rem]"
        />
        <Button type="button" variant="outline" onClick={add} disabled={!draft.trim()}>
          Add
        </Button>
      </div>
      <DraftError id={errorId} error={error} />
    </div>
  )
}

export function CidrEditor({ value, onChange, ref }: { value: CidrRule[]; onChange: (v: CidrRule[]) => void; ref?: React.Ref<Pending<CidrRule>> }) {
  const [cidr, setCidr] = React.useState("")
  const [ports, setPorts] = React.useState("")
  const [error, setError] = React.useState<string | null>(null)
  const errorId = React.useId()
  const add = () => {
    const c = cidr.trim()
    const list = ports
      .split(/[,\s]+/)
      .filter(Boolean)
      .map(Number)
    if (!c && !list.length) return value
    const problem = !c
      ? "Enter the IP range these ports belong to."
      : value.some((r) => r.cidr === c)
        ? "Already in the list."
        : list.some((p) => !Number.isInteger(p) || p < 1 || p > 65535)
          ? "Ports must be numbers between 1 and 65535."
          : null
    setError(problem)
    if (problem) return null
    const next = [...value, list.length ? { cidr: c, ports: list } : { cidr: c }]
    onChange(next)
    setCidr("")
    setPorts("")
    return next
  }
  React.useImperativeHandle(ref, () => ({ flush: add }))
  const field = { "aria-invalid": !!error, "aria-describedby": error ? errorId : undefined, onKeyDown: onEnter(add) }
  return (
    <div className="w-full space-y-2">
      {value.length > 0 && (
        <ul className="divide-y rounded-lg border">
          {value.map((r) => (
            <li key={r.cidr} className="flex items-center gap-3 px-3 py-1.5 text-sm">
              <span className="font-mono text-[0.8125rem]">{r.cidr}</span>
              <span className="text-xs text-muted-foreground">{r.ports?.length ? `ports ${r.ports.join(", ")}` : "all ports except 53"}</span>
              <IconBtn label={`Remove ${r.cidr}`} size="icon-sm" className="ml-auto" onClick={() => onChange(value.filter((x) => x.cidr !== r.cidr))}>
                <Trash2Icon />
              </IconBtn>
            </li>
          ))}
        </ul>
      )}
      <div className="flex flex-wrap gap-2">
        <Input
          aria-label="IP range"
          value={cidr}
          placeholder="10.20.30.0/24"
          onChange={(e) => (setCidr(e.target.value), setError(null))}
          className="w-44 font-mono text-[0.8125rem]"
          {...field}
        />
        <Input
          aria-label="Ports (optional, comma separated)"
          value={ports}
          placeholder="Ports, e.g. 443, 22 (optional)"
          onChange={(e) => (setPorts(e.target.value), setError(null))}
          className="w-60 font-mono text-[0.8125rem]"
          {...field}
        />
        <Button type="button" variant="outline" onClick={add} disabled={!cidr.trim()}>
          Add
        </Button>
      </div>
      <DraftError id={errorId} error={error} />
    </div>
  )
}

const FormError = React.createContext<string | undefined>(undefined)

export function FieldBlock({
  label,
  htmlFor,
  hint,
  error,
  children,
  className,
}: {
  label: string
  htmlFor?: string
  hint?: React.ReactNode
  error?: string | null
  children: React.ReactNode
  className?: string
}) {
  const id = React.useId()
  const formError = React.useContext(FormError)
  const existingDescribedBy = React.isValidElement<{ "aria-describedby"?: string }>(children) ? children.props["aria-describedby"] : undefined
  const describedBy = [error ? `${id}-error` : hint ? `${id}-hint` : undefined, existingDescribedBy, formError].filter(Boolean).join(" ")
  const field = {
    ...(!htmlFor && { "aria-labelledby": `${id}-label` }),
    ...(describedBy && { "aria-describedby": describedBy }),
    ...(error && { "aria-invalid": true }),
  }
  return (
    <div className={cn("min-w-0 space-y-1.5", className)}>
      <Label id={`${id}-label`} htmlFor={htmlFor}>
        {label}
      </Label>
      {React.isValidElement(children) ? React.cloneElement(children, field) : children}
      {hint && !error && (
        <p id={`${id}-hint`} className="text-xs [overflow-wrap:anywhere] text-muted-foreground">
          {hint}
        </p>
      )}
      {error && (
        <p id={`${id}-error`} role="alert" className="text-xs [overflow-wrap:anywhere] text-destructive">
          {error}
        </p>
      )}
    </div>
  )
}

export function EventsPicker({ value, onChange }: { value: string[]; onChange: (v: string[]) => void }) {
  const preset = eventPreset(value)
  const selected = preset === "all" ? EVENT_TYPES : value
  const visible = visibleEvents(useDb())
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2">
        {(
          [
            ["actionable", "Actionable events", ACTIONABLE_EVENTS],
            ["all", "All events", ALL_EVENTS],
          ] as const
        ).map(([key, label, events]) => (
          <Button
            key={key}
            type="button"
            size="sm"
            variant={preset === key ? "secondary" : "outline"}
            aria-pressed={preset === key}
            onClick={() => onChange(events)}
          >
            {preset === key && <CheckIcon />} {label}
          </Button>
        ))}
      </div>
      <p className="text-xs text-muted-foreground">
        {preset === "actionable"
          ? "Everything except “Turn completed”, so routine replies don't notify you. Tick “Turn completed” to include it."
          : preset === "all"
            ? "Every event, including each completed turn."
            : `Your own selection: ${visible.filter((e) => selected.includes(e)).length} of ${visible.length} events.`}
      </p>
      <div role="group" aria-label="Events" className="grid gap-x-4 gap-y-1.5 rounded-lg border p-3 sm:grid-cols-2">
        {visible.map((event) => (
          <label key={event} className="flex cursor-pointer items-center gap-2 text-sm">
            <Checkbox
              checked={selected.includes(event)}
              onCheckedChange={(checked) => {
                const next = EVENT_TYPES.filter((e) => (e === event ? checked === true : selected.includes(e)))
                onChange(next.length === EVENT_TYPES.length ? ALL_EVENTS : next)
              }}
            />
            {EVENT_LABEL[event]}
          </label>
        ))}
      </div>
      {value.length === 0 && (
        <p role="alert" className="text-xs text-destructive">
          Choose at least one event. To stop notifications for a while, turn the channel off instead.
        </p>
      )}
    </div>
  )
}

export function useEdit<T>() {
  const [state, setState] = React.useState<{ open: boolean; item: T | null }>({ open: false, item: null })
  return {
    item: state.item,
    open: (item: T | null = null) => setState({ open: true, item }),
    close: () => setState((s) => ({ ...s, open: false })),
    dialog: { open: state.open, onOpenChange: (open: boolean) => setState((s) => ({ ...s, open })) },
  }
}

export function FormDialog({
  open,
  onOpenChange,
  children,
  className,
  ...content
}: { open: boolean; onOpenChange: (open: boolean) => void; children: React.ReactNode; className?: string } & Pick<
  React.ComponentProps<typeof DialogContent>,
  "onEscapeKeyDown" | "onInteractOutside"
>) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={cn("flex max-h-[92svh] flex-col gap-0 p-0 sm:max-w-xl", className)} onInteractOutside={(e) => e.preventDefault()} {...content}>
        {children}
      </DialogContent>
    </Dialog>
  )
}

export function DialogForm<T>({
  icon,
  title,
  description,
  submitLabel,
  canSubmit = true,
  errorTitle = "Could not save",
  destructive,
  noValidate,
  save,
  onSaved,
  onCancel,
  children,
}: {
  icon?: React.ReactNode
  title: string
  description: React.ReactNode
  submitLabel: string
  canSubmit?: boolean
  errorTitle?: string
  destructive?: boolean
  noValidate?: boolean
  save: () => Promise<Result<T> | null> | null
  onSaved: (value: T) => void
  onCancel: () => void
  children: React.ReactNode
}) {
  const [error, setError] = React.useState<string | null>(null)
  const [busy, run] = useBusy()
  const errorId = React.useId()
  const submit = (e: React.FormEvent) => {
    e.preventDefault()
    void run(async () => {
      const r = await save()
      if (!r) return
      if (r.ok) onSaved(r.value)
      else setError(r.error)
    })
  }
  return (
    <>
      <DialogHeader className="border-b px-5 py-4">
        <DialogTitle className={cn(icon && "flex items-start gap-2 pr-6 [&>svg]:mt-0.5 [&>svg]:size-4 [&>svg]:shrink-0 [&>svg]:text-muted-foreground")}>
          {icon}
          {title}
        </DialogTitle>
        <DialogDescription>{description}</DialogDescription>
      </DialogHeader>
      <form onSubmit={submit} onChange={() => setError(null)} noValidate={noValidate} className="flex min-h-0 flex-1 flex-col">
        <FormError value={error ? errorId : undefined}>
          <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-5 py-4">{children}</div>
        </FormError>
        {error && (
          <div id={errorId} role="alert" className="border-t px-5 py-3">
            <Callout tone="rose" title={errorTitle}>
              {error}
            </Callout>
          </div>
        )}
        <DialogFooter className="m-0 border-t px-5 py-3">
          <Button type="button" variant="outline" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" variant={destructive ? "destructive" : "default"} disabled={busy || !canSubmit}>
            {submitLabel}
          </Button>
        </DialogFooter>
      </form>
    </>
  )
}
