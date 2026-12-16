import { cn } from "cn"
import {
  ArrowLeftIcon,
  ChevronDownIcon,
  CopyIcon,
  DownloadIcon,
  ExternalLinkIcon,
  FileCodeIcon,
  FileTextIcon,
  GitPullRequestIcon,
  HashIcon,
  MessageSquareIcon,
  PaperclipIcon,
  SquarePenIcon,
  XIcon,
} from "lucide-react"
import * as React from "react"
import { useNavigate } from "react-router"

import { openExternal } from "@/components/chat/markdown"
import { BLANK_SETUP, type SessionSetup } from "@/components/chat/pickers"
import { ConfBadge, DATA_SOURCE_KIND_NAME, IntegrityBadge, Pill } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Kbd } from "@/components/ui/kbd"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { Spinner } from "@/components/ui/spinner"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { previewDocument, searchAttachmentUrl } from "@/lib/actions"
import type { Failure } from "@/lib/api"
import { bytes, fullTime, plural, relTime } from "@/lib/format"
import { setDraft, useDb, useStore } from "@/lib/store"
import { toast } from "@/lib/toast"
import type { DataSourceKind, ID, SearchDocument } from "@/lib/types"
import { useUi } from "@/lib/ui"

export type PreviewTarget = { dataSourceId: ID; docId: string; hitStartLine: number | null; hitEndLine: number | null }

const KIND_ICON = { slack: HashIcon, discord: MessageSquareIcon, github: GitPullRequestIcon, push: FileTextIcon, workspace_logs: FileTextIcon }

export function SourceKindIcon({ kind, className }: { kind: DataSourceKind; className?: string }) {
  const Icon = KIND_ICON[kind]
  return <Icon aria-hidden className={className} />
}

export function DocumentPreview({
  open,
  target,
  currentWorkspaceId,
  onBack,
  onClose,
}: {
  open: boolean
  target: PreviewTarget | null
  currentWorkspaceId: ID | undefined
  onBack: () => void
  onClose: () => void
}) {
  const toComposer = React.useRef(false)
  return (
    <Sheet open={open && !!target} onOpenChange={(next) => !next && onClose()}>
      <SheetContent
        side="right"
        showCloseButton={false}
        className="gap-0 p-0 data-[side=right]:w-[min(46rem,100vw)] data-[side=right]:sm:max-w-[46rem]"
        onEscapeKeyDown={(e) => {
          e.preventDefault()
          onBack()
        }}
        onCloseAutoFocus={(e) => {
          if (useUi.getState().paletteMode === "open") return e.preventDefault()
          if (!toComposer.current) return
          toComposer.current = false
          e.preventDefault()
          const composer = document.querySelector<HTMLTextAreaElement>("#main textarea")
          composer?.focus()
          composer?.setSelectionRange(composer.value.length, composer.value.length)
        }}
      >
        <div className="flex shrink-0 items-center justify-between gap-2 border-b px-4 py-2.5">
          <Button variant="ghost" size="sm" className="-ml-2 text-muted-foreground hover:text-foreground" onClick={onBack}>
            <ArrowLeftIcon />
            Back to search
            <Kbd aria-hidden className="ml-1 max-sm:hidden">
              Esc
            </Kbd>
          </Button>
          <Button variant="ghost" size="icon-sm" aria-label="Close preview" onClick={onClose}>
            <XIcon />
          </Button>
        </div>
        {target && (
          <Preview
            key={JSON.stringify([target.dataSourceId, target.docId, target.hitStartLine, target.hitEndLine])}
            target={target}
            currentWorkspaceId={currentWorkspaceId}
            onBack={onBack}
            onStartPlan={() => {
              toComposer.current = true
              onClose()
            }}
          />
        )}
      </SheetContent>
    </Sheet>
  )
}

function Preview({
  target,
  currentWorkspaceId,
  onBack,
  onStartPlan,
}: {
  target: PreviewTarget
  currentWorkspaceId: ID | undefined
  onBack: () => void
  onStartPlan: () => void
}) {
  const { dataSourceId, docId, hitStartLine } = target
  const hitEndLine = target.hitEndLine ?? hitStartLine
  const db = useDb()
  const [doc, setDoc] = React.useState<SearchDocument | null>(null)
  const [failure, setFailure] = React.useState<Failure | null>(null)
  const [attempt, setAttempt] = React.useState(0)
  const [loading, setLoading] = React.useState<"before" | "after" | null>(null)
  const [announcement, setAnnouncement] = React.useState("")
  const region = React.useRef<HTMLDivElement>(null)
  const match = React.useRef<HTMLDivElement>(null)
  const below = React.useRef<number | null>(null)
  const checked = React.useRef(db)
  const loaded = !!doc

  const load = React.useCallback(
    (lines: { focus_line?: string; start_line?: string; end_line?: string; limit?: string }, signal?: AbortSignal) =>
      previewDocument({ data_source_id: dataSourceId, doc_id: docId, current_workspace_id: currentWorkspaceId, ...lines }, signal),
    [dataSourceId, docId, currentWorkspaceId],
  )

  React.useEffect(() => {
    if (loaded) return
    const stop = new AbortController()
    void load({ focus_line: hitStartLine?.toString() }, stop.signal).then((r) => {
      if (stop.signal.aborted) return
      if (r.ok) setDoc(r.value)
      else setFailure(r)
    })
    return () => stop.abort()
  }, [load, hitStartLine, loaded, attempt])

  React.useEffect(() => {
    if (!loaded || checked.current === db) return
    checked.current = db
    const stop = new AbortController()
    void load({ limit: "1" }, stop.signal).then((r) => {
      if (stop.signal.aborted) return
      if (r.ok) {
        const { eligibleWorkspaces, attachments, confidentiality, integrity } = r.value
        setDoc((shown) => shown && { ...shown, eligibleWorkspaces, attachments, confidentiality, integrity })
      } else if (r.code === "not_found") setFailure(r)
    })
    return () => stop.abort()
  }, [db, load, loaded])

  const showMatch = () => {
    if (region.current && match.current) region.current.scrollTop = match.current.offsetTop - region.current.clientHeight / 2
  }
  React.useLayoutEffect(showMatch, [loaded])

  React.useLayoutEffect(() => {
    if (region.current && below.current !== null) region.current.scrollTop = region.current.scrollHeight - below.current
    below.current = null
  }, [doc?.startLine])

  const extend = async (side: "before" | "after") => {
    if (!doc || loading) return
    setLoading(side)
    const r = await load(side === "before" ? { end_line: String(doc.startLine - 1) } : { start_line: String(doc.endLine + 1) })
    setLoading(null)
    if (!r.ok) {
      if (r.code === "not_found") setFailure(r)
      else toast.error(r.error)
      return
    }
    const more = r.value
    if (side === "before" && region.current) below.current = region.current.scrollHeight - region.current.scrollTop
    setDoc({
      ...doc,
      ...(side === "before"
        ? { startLine: more.startLine, hasMoreBefore: more.hasMoreBefore, lines: [...more.lines, ...doc.lines] }
        : { endLine: Math.max(more.endLine, doc.endLine), hasMoreAfter: more.hasMoreAfter, lines: [...doc.lines, ...more.lines] }),
      truncatedByBytes: doc.truncatedByBytes || more.truncatedByBytes,
    })
    setAnnouncement(more.lines.length ? `Loaded lines ${more.startLine} to ${more.endLine}.` : "No more lines.")
    if (side === "before" ? !more.hasMoreBefore : !more.hasMoreAfter) region.current?.focus({ preventScroll: true })
  }

  if (failure) {
    const gone = failure.code === "not_found"
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
        <SheetHeader role="alert" className="items-center p-0">
          <SheetTitle>{gone ? "Document unavailable" : "Can't show this document"}</SheetTitle>
          <SheetDescription>{gone ? "This document was removed or you no longer have access to its data source." : failure.error}</SheetDescription>
        </SheetHeader>
        <div className="mt-2 flex gap-2">
          {!gone && (
            <Button
              size="sm"
              onClick={() => {
                setFailure(null)
                setDoc(null)
                setAttempt(attempt + 1)
              }}
            >
              Try again
            </Button>
          )}
          <Button variant="outline" size="sm" onClick={onBack}>
            Back to search
          </Button>
        </div>
      </div>
    )
  }
  if (!doc) {
    return (
      <div className="flex flex-1 items-center justify-center">
        <SheetTitle className="sr-only">Document preview</SheetTitle>
        <SheetDescription className="sr-only">The document is loading.</SheetDescription>
        <Spinner />
      </div>
    )
  }

  const reference = referenceTo(doc, hitStartLine, hitEndLine)
  return (
    <>
      <SheetHeader className="shrink-0 gap-2 border-b bg-muted/20 px-5 py-4">
        <div className="flex flex-wrap items-center gap-1.5">
          <Pill icon={<SourceKindIcon kind={doc.dataSourceKind} />}>{doc.dataSourceName}</Pill>
          <Pill>{DATA_SOURCE_KIND_NAME[doc.dataSourceKind]}</Pill>
          <ConfBadge value={doc.confidentiality} />
          <IntegrityBadge value={doc.integrity} />
          {doc.prettyPrintedJson && (
            <Pill tone="sky" icon={<FileCodeIcon />}>
              Formatted JSON
            </Pill>
          )}
        </div>
        <SheetTitle className="line-clamp-3 leading-snug font-semibold [overflow-wrap:anywhere]">{doc.title || doc.docId}</SheetTitle>
        <SheetDescription className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs">
          {doc.author && <span className="[overflow-wrap:anywhere]">By {doc.author}</span>}
          {doc.ts && <span title={fullTime(doc.ts)}>{relTime(doc.ts)}</span>}
          <span className="line-clamp-2 font-mono [overflow-wrap:anywhere]">{doc.docId}</span>
          {doc.totalLines > 0 && <span className="tabular-nums">{plural(doc.totalLines, "line")}</span>}
        </SheetDescription>
        <div className="mt-1 flex flex-wrap items-center gap-2">
          <StartPlan workspaces={doc.eligibleWorkspaces} currentWorkspaceId={currentWorkspaceId} reference={reference} onStart={onStartPlan} />
          <Button
            variant="outline"
            size="sm"
            onClick={async () => {
              const copied = await navigator.clipboard?.writeText(reference).then(
                () => true,
                () => false,
              )
              if (copied) toast.success("Reference copied")
              else toast.error("Your browser didn't allow copying. Open the Console over HTTPS and try again.")
            }}
          >
            <CopyIcon />
            Copy reference
          </Button>
          {doc.sourceUrl && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => void openExternal(doc.sourceUrl!, "This link came from an indexed data source. Check the address before you continue.")}
            >
              <ExternalLinkIcon />
              Open source
            </Button>
          )}
        </div>
      </SheetHeader>

      {hitStartLine !== null && doc.totalLines > 0 && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b bg-amber-500/8 px-5 py-1.5 text-xs text-amber-950 dark:text-amber-200">
          <span>Matched {hitEndLine! > hitStartLine ? `lines ${hitStartLine}–${hitEndLine}` : `line ${hitStartLine}`}</span>
          <button
            type="button"
            onClick={showMatch}
            className="rounded-xs font-medium underline underline-offset-2 outline-none hover:opacity-80 focus-visible:ring-2 focus-visible:ring-ring"
          >
            Jump to match
          </button>
        </div>
      )}

      <div
        ref={region}
        role="region"
        aria-label="Document contents"
        tabIndex={0}
        className="relative min-h-0 flex-1 overflow-y-auto bg-background py-3 outline-none [overflow-anchor:none] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      >
        {doc.totalLines === 0 && <p className="px-5 py-7 text-center text-sm text-muted-foreground">This document has no body text.</p>}
        {doc.hasMoreBefore && (
          <div className="mb-2 flex justify-center px-4">
            <Button variant="outline" size="sm" aria-disabled={!!loading} onClick={() => void extend("before")}>
              {loading === "before" && <Spinner decorative />}
              Load earlier lines (before line {doc.startLine})
            </Button>
          </div>
        )}
        <div className="font-mono text-[0.78125rem] leading-relaxed">
          {doc.lines.map((line, i) => {
            const number = doc.startLine + i
            const matched = hitStartLine !== null && number >= hitStartLine && number <= hitEndLine!
            return (
              <div
                key={number}
                ref={number === hitStartLine ? match : undefined}
                data-matched={matched || undefined}
                className={cn("flex gap-3 border-l-2 border-transparent px-4 py-px", matched && "border-amber-500 bg-amber-500/12 dark:bg-amber-400/12")}
              >
                <span aria-hidden className="min-w-8 shrink-0 text-right text-[0.6875rem] text-muted-foreground tabular-nums select-none">
                  {number}
                </span>
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere] whitespace-pre-wrap">{line || " "}</span>
              </div>
            )
          })}
        </div>
        {doc.truncatedByBytes && (
          <p className="mx-5 mt-3 rounded-md border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
            A very long line was shortened to 64 KB so your browser can show it.
          </p>
        )}
        {doc.hasMoreAfter && (
          <div className="mt-3 flex justify-center px-4">
            <Button variant="outline" size="sm" aria-disabled={!!loading} onClick={() => void extend("after")}>
              {loading === "after" && <Spinner decorative />}
              Load more lines (after line {doc.endLine})
            </Button>
          </div>
        )}
      </div>
      <p role="status" className="sr-only">
        {announcement}
      </p>

      {doc.attachments.length > 0 && (
        <section aria-label="Attachments" className="max-h-[30%] shrink-0 overflow-y-auto border-t bg-muted/20 px-5 py-3">
          <p className="mb-2 flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <PaperclipIcon className="size-3.5" aria-hidden />
            {plural(doc.attachments.length, "attachment")}
          </p>
          <ul className="space-y-1.5">
            {doc.attachments.map((a) => (
              <li key={a.id} className="flex items-center justify-between gap-2 rounded-lg border bg-card px-3 py-1.5">
                <div className="min-w-0 flex-1">
                  <p className="truncate font-mono text-xs font-medium">{a.filename}</p>
                  <p className="text-[0.6875rem] text-muted-foreground">
                    {a.mimeType} · {bytes(a.sizeBytes)}
                  </p>
                </div>
                <Button asChild variant="outline" size="xs">
                  <a
                    href={searchAttachmentUrl({ data_source_id: dataSourceId, doc_id: docId, attachment_id: a.id })}
                    download
                    aria-label={`Download ${a.filename}`}
                  >
                    <DownloadIcon />
                    Download
                  </a>
                </Button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  )
}

function referenceTo(doc: SearchDocument, start: number | null, end: number | null): string {
  const lines = start === null ? "" : end !== null && end > start ? `, lines ${start}-${end}` : `, line ${start}`
  return `${doc.dataSourceName} (data_source_id: ${doc.dataSourceId}, doc_id: ${doc.docId}${lines})`
}

function StartPlan({
  workspaces,
  currentWorkspaceId,
  reference,
  onStart,
}: {
  workspaces: SearchDocument["eligibleWorkspaces"]
  currentWorkspaceId: ID | undefined
  reference: string
  onStart: () => void
}) {
  const paused = useDb().serverBlock === "paused"
  const navigate = useNavigate()
  const first = workspaces[0]
  if (!first) return null

  const start = (workspaceId: ID) => {
    const { drafts } = useStore.getState()
    const written = (drafts[workspaceId] as string | undefined) ?? ""
    setDraft(`${workspaceId}:setup`, { ...BLANK_SETUP, ...(drafts[`${workspaceId}:setup`] as SessionSetup | undefined), entry: "plan" })
    setDraft(workspaceId, `Please review this document from ${reference}:\n\n${written.trim() ? written : ""}`)
    onStart()
    navigate(`/w/${workspaceId}/new`)
  }
  const main = (
    <Button size="sm" disabled={paused} className={cn(workspaces.length > 1 && "rounded-r-none")} onClick={() => start(first.id)}>
      <SquarePenIcon />
      <span className="max-w-52 truncate">{first.id === currentWorkspaceId ? "Start Plan session" : `Start Plan in ${first.name}`}</span>
    </Button>
  )
  const buttons =
    workspaces.length === 1 ? (
      main
    ) : (
      <span className="inline-flex items-center gap-px">
        {main}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="sm" disabled={paused} aria-label="Choose a workspace for the Plan session" className="rounded-l-none px-2">
              <ChevronDownIcon />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-64">
            <DropdownMenuLabel className="text-xs text-muted-foreground">Start Plan session in…</DropdownMenuLabel>
            {workspaces.map((w) => {
              const notes = [w.id === currentWorkspaceId && "current", workspaces.some((x) => x.id !== w.id && x.name === w.name) && w.ownerLabel]
              return (
                <DropdownMenuItem key={w.id} onSelect={() => start(w.id)} className="justify-between gap-2">
                  <span className="truncate font-medium">{w.name}</span>
                  <span className="shrink-0 text-xs text-muted-foreground">{notes.filter(Boolean).join(" · ")}</span>
                </DropdownMenuItem>
              )
            })}
          </DropdownMenuContent>
        </DropdownMenu>
      </span>
    )
  if (!paused) return buttons
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span tabIndex={0} className="inline-flex rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring">
          {buttons}
        </span>
      </TooltipTrigger>
      <TooltipContent>A System Admin paused hortus, so new sessions can't start.</TooltipContent>
    </Tooltip>
  )
}
