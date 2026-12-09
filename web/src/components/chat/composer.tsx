import { cn } from "cn"
import { ArrowUpIcon, ClockIcon, FileIcon, PaperclipIcon, PencilIcon, SparklesIcon, SquareIcon, UploadIcon, XIcon, ZapIcon } from "lucide-react"
import * as React from "react"

import { useSlashSkills } from "@/components/chat/slash-skills"
import { IconBtn, PiBadge } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { Spinner } from "@/components/ui/spinner"
import { useLeave } from "@/hooks/use-leave"
import { touchOnly } from "@/hooks/use-mobile"
import { deleteUpload, uploadFile } from "@/lib/actions"
import { focusSibling } from "@/lib/focus"
import { bytes, plural, truncate } from "@/lib/format"
import { userName } from "@/lib/perms"
import { useDb, useDraft, useStore } from "@/lib/store"
import { toast } from "@/lib/toast"
import type { ID, PendingMessage, Workspace } from "@/lib/types"

export type ComposerHandle = { focus: () => void; restore: (text: string, attachmentIds: ID[]) => void }

export function Composer({
  workspace,
  cwd = "",
  planModeHint,
  draftKey,
  placeholder,
  onSubmit,
  running,
  onStop,
  disabled,
  toolbar,
  autoFocus,
  describedBy,
  stopLabel = "Stop the agent",
  sendLabel = "Send: the agent reads it when its current step is done",
  ref,
}: {
  workspace: Workspace
  cwd?: string
  planModeHint?: boolean
  draftKey: string
  placeholder: string
  onSubmit: (text: string, attachmentIds: ID[]) => Promise<boolean>
  running?: boolean
  onStop?: () => void
  disabled?: boolean
  toolbar?: React.ReactNode
  autoFocus?: boolean
  describedBy?: string
  stopLabel?: string
  sendLabel?: string
  ref?: React.Ref<ComposerHandle>
}) {
  const db = useDb()
  const [text, setText] = useDraft(draftKey, "")
  const [attached, setAttached] = React.useState<ID[]>([])
  const [dragging, setDragging] = React.useState(false)
  const [busy, setBusy] = React.useState<"uploading" | "sending" | null>(null)
  const area = React.useRef<HTMLTextAreaElement>(null)
  const action = React.useRef<HTMLButtonElement>(null)
  const picker = React.useRef<HTMLInputElement>(null)
  const depth = React.useRef(0)
  const unsent = React.useRef<ID[]>([])
  const seen = React.useRef<ID[]>([])
  const uploads = db.uploads.filter((u) => attached.includes(u.id))
  const typed = !!text.trim() || attached.length > 0
  const ready = typed && !disabled && !busy
  const slash = useSlashSkills({ workspace, cwd, text, setText, area, disabled, resetKey: draftKey, planMode: planModeHint, enterSendsExactMatch: true })
  const mounted = useLeave(() => {
    for (const id of unsent.current) void deleteUpload(workspace.id, id)
  })

  React.useEffect(() => {
    unsent.current = attached
  }, [attached])

  React.useEffect(() => {
    const now = db.uploads.map((u) => u.id)
    const gone = seen.current.filter((id) => !now.includes(id))
    seen.current = now
    if (gone.length) setAttached((ids) => ids.filter((id) => !gone.includes(id)))
  }, [db.uploads])

  React.useImperativeHandle(ref, () => ({
    focus: () => area.current?.focus(),
    restore: (restored: string, ids: ID[]) => {
      const current = (useStore.getState().drafts[draftKey] as string | undefined) ?? ""
      const next = current.trim() ? `${restored}\n\n${current}` : restored
      setText(next)
      setAttached((current) => [...ids.filter((id) => !current.includes(id) && db.uploads.some((u) => u.id === id)), ...current])
      requestAnimationFrame(() => {
        area.current?.focus()
        area.current?.setSelectionRange(next.length, next.length)
      })
    },
  }))

  React.useEffect(() => {
    const el = area.current
    if (!el) return
    el.setSelectionRange(el.value.length, el.value.length)
    el.scrollTop = el.scrollHeight
  }, [])

  React.useLayoutEffect(() => {
    const el = area.current
    if (!el) return
    el.style.height = "0px"
    el.style.height = `${Math.min(el.scrollHeight, 240)}px`
  }, [text])

  React.useLayoutEffect(() => {
    if (!running && document.activeElement === action.current) area.current?.focus()
  }, [running])

  const attach = async (files: Iterable<File>) => {
    if (busy === "sending") return
    setBusy("uploading")
    for (const file of files) {
      const r = await uploadFile(workspace.id, file)
      if (!r.ok) toast.error(`${file.name}: ${r.error}`)
      else if (mounted.current) setAttached((ids) => [...ids, r.value.id])
      else void deleteUpload(workspace.id, r.value.id)
    }
    setBusy(null)
  }

  const submit = async () => {
    if (!ready) return
    if (slash.blockingError) return void toast.error(slash.blockingError)
    setBusy("sending")
    unsent.current = []
    if (await onSubmit(text.trim(), attached)) {
      setText("")
      setAttached([])
    } else unsent.current = attached
    setBusy(null)
  }

  const onDrag = React.useEffectEvent((e: DragEvent) => {
    if (!e.dataTransfer?.types.includes("Files")) return
    const open = !disabled && !document.querySelector("[role=dialog],[role=alertdialog]")
    if (e.type === "dragenter") depth.current += 1
    else if (e.type === "dragleave") depth.current = Math.max(0, depth.current - 1)
    else if (e.type === "drop") depth.current = 0
    if (open) e.preventDefault()
    if (open && e.type === "drop") void attach(e.dataTransfer.files)
    setDragging(open && depth.current > 0)
  })
  React.useEffect(() => {
    const handle = (e: DragEvent) => onDrag(e)
    const types = ["dragenter", "dragover", "dragleave", "drop"] as const
    for (const type of types) document.addEventListener(type, handle)
    return () => {
      for (const type of types) document.removeEventListener(type, handle)
    }
  }, [])

  return (
    <div
      className={cn(
        "relative rounded-[1.4rem] border bg-background shadow-sm transition-shadow focus-within:border-foreground/25 focus-within:shadow-md dark:bg-muted/40",
        dragging && "border-brand ring-2 ring-brand/30",
        disabled && "opacity-70",
      )}
    >
      {dragging && (
        <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center gap-2 rounded-[1.4rem] bg-background/90 text-sm font-medium">
          <UploadIcon className="size-4" aria-hidden /> Drop files to attach them
        </div>
      )}
      {slash.list}
      {uploads.length > 0 && (
        <ul className="flex flex-wrap gap-2 px-3.5 pt-3" aria-label="Attachments">
          {uploads.map((u) => (
            <li key={u.id} className="flex max-w-full items-center gap-2 rounded-xl border bg-muted/50 py-1 pr-1 pl-2.5 text-xs">
              <FileIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
              <span className="truncate font-medium">{u.filename}</span>
              <span className="shrink-0 text-muted-foreground">{bytes(u.sizeBytes)}</span>
              {u.piFlagged && <PiBadge />}
              <button
                type="button"
                aria-label={`Remove attachment ${u.filename}`}
                disabled={busy === "sending"}
                onClick={(e) => {
                  focusSibling(e.currentTarget, area.current)
                  setAttached((ids) => ids.filter((id) => id !== u.id))
                  void deleteUpload(workspace.id, u.id)
                }}
                className="flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
              >
                <XIcon className="size-3" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <textarea
        {...slash.textareaProps}
        ref={area}
        aria-label="Message to hortus"
        aria-describedby={describedBy}
        rows={1}
        value={text}
        autoFocus={autoFocus && !disabled}
        disabled={disabled}
        placeholder={placeholder}
        enterKeyHint={touchOnly() ? "enter" : "send"}
        onChange={(e) => {
          setText(e.target.value)
          slash.syncCaret()
        }}
        onPaste={(e) => {
          const { files } = e.clipboardData
          if (!files.length || (e.clipboardData.getData("text/plain") && e.clipboardData.getData("text/html"))) return
          e.preventDefault()
          void attach(files)
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return
          if (slash.onKeyDown(e)) return
          if (e.key === "Escape" && running && !typed) return onStop?.()
          if (e.key !== "Enter" || e.shiftKey || touchOnly()) return
          e.preventDefault()
          void submit()
        }}
        className="block max-h-60 min-h-[3.25rem] w-full resize-none bg-transparent px-4.5 pt-3.5 pb-1 text-[0.9375rem] leading-relaxed outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed"
      />
      {slash.line}
      <div className="flex items-center gap-1 px-2.5 pb-2.5">
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          tabIndex={-1}
          aria-label="Files to attach"
          onChange={(e) => {
            void attach([...(e.target.files ?? [])])
            e.target.value = ""
          }}
        />
        <IconBtn
          label={`Attach files (up to ${db.limits.maxUploadMb} MB each)`}
          className="rounded-full"
          disabled={disabled || !!busy}
          onClick={() => picker.current?.click()}
        >
          <PaperclipIcon />
        </IconBtn>
        <IconBtn
          label="Start a skill (type /)"
          className={cn("rounded-full", slash.open && "bg-muted text-foreground")}
          disabled={disabled}
          onClick={slash.insertSlash}
        >
          <SparklesIcon />
        </IconBtn>
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
          {toolbar}
          {(busy === "uploading" || attached.length > uploads.length) && (
            <span role="status" className="flex items-center gap-1.5 px-1 text-xs text-muted-foreground">
              <Spinner decorative className="size-3.5" /> Uploading…
            </span>
          )}
        </div>
        {running && (
          <IconBtn
            ref={action}
            label={typed ? stopLabel : `${stopLabel} (Esc)`}
            variant={ready ? "outline" : "default"}
            className="rounded-full"
            onClick={() => {
              area.current?.focus()
              onStop?.()
            }}
          >
            <SquareIcon className="size-3 fill-current" />
          </IconBtn>
        )}
        {(!running || ready) && (
          <IconBtn
            label={running ? sendLabel : "Send message"}
            variant="default"
            className="rounded-full"
            disabled={!ready}
            onClick={() => {
              area.current?.focus()
              void submit()
            }}
          >
            <ArrowUpIcon />
          </IconBtn>
        )}
      </div>
      {slash.sheet}
    </div>
  )
}

export function ComposerNote({ children, id }: { children: React.ReactNode; id?: string }) {
  return (
    <p id={id} className="mt-2 px-2 text-center text-xs text-muted-foreground">
      {children}
    </p>
  )
}

export function PendingMessageList({
  messages,
  note,
  onEdit,
  onRemove,
  onSendNow,
  sendNowHint = "stops the agent's current step",
}: {
  messages: PendingMessage[]
  note: string
  onEdit?: (m: PendingMessage) => void
  onRemove: (m: PendingMessage) => void
  onSendNow?: (m: PendingMessage) => void
  sendNowHint?: string
}) {
  const db = useDb()
  return (
    <>
      <p role="status" className="sr-only">
        {messages.length > 0 && `${plural(messages.length, "message")} waiting for the agent.`}
      </p>
      {messages.length > 0 && (
        <section aria-label="Messages waiting for the agent" className="rounded-2xl border bg-muted/30 p-1.5">
          <p className="flex items-center gap-1.5 px-2 pt-0.5 pb-1.5 text-xs text-muted-foreground">
            <ClockIcon className="size-3.5 shrink-0" aria-hidden />
            <span>
              {plural(messages.length, "message")} waiting. {note}
            </span>
          </p>
          <ul className="space-y-1">
            {messages.map((m) => {
              const mine = m.userId === db.me.id
              const short = truncate(m.text.replace(/\s+/g, " "), 40) || plural(m.attachmentIds.length, "attached file")
              return (
                <li key={m.id} className="flex items-start gap-1 rounded-xl border bg-background py-1 pr-1 pl-3 text-sm">
                  <div className="min-w-0 flex-1 py-1">
                    {!mine && <p className="text-xs text-muted-foreground">{userName(db, m.userId)}</p>}
                    {m.text && <p className="line-clamp-3 break-words whitespace-pre-wrap">{m.text}</p>}
                    {m.attachmentIds.length > 0 && (
                      <p className="mt-0.5 flex items-center gap-1 text-xs text-muted-foreground">
                        <PaperclipIcon className="size-3" aria-hidden /> {plural(m.attachmentIds.length, "attached file")}
                      </p>
                    )}
                  </div>
                  {mine && (
                    <>
                      {onSendNow && (
                        <Button
                          size="xs"
                          variant="outline"
                          className="mt-0.5 shrink-0"
                          aria-label={`Send now: “${short}”, ${sendNowHint}`}
                          onClick={() => onSendNow(m)}
                        >
                          <ZapIcon className="size-3" /> Send now
                        </Button>
                      )}
                      {onEdit && (
                        <IconBtn label={`Edit “${short}” in the message box`} size="icon-sm" className="shrink-0" onClick={() => onEdit(m)}>
                          <PencilIcon />
                        </IconBtn>
                      )}
                      <IconBtn
                        label={`Remove “${short}”`}
                        size="icon-sm"
                        className="shrink-0"
                        onClick={(e) => {
                          onRemove(m)
                          focusSibling(e.currentTarget)
                        }}
                      >
                        <XIcon />
                      </IconBtn>
                    </>
                  )}
                </li>
              )
            })}
          </ul>
        </section>
      )}
    </>
  )
}
