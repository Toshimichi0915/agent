import { cn } from "cn"
import { ChevronRightIcon, HistoryIcon, MessageSquareIcon, SearchIcon } from "lucide-react"
import * as React from "react"
import { Link, useLocation, useNavigate, useNavigationType, useSearchParams } from "react-router"

import { REQUEST_OUTCOME_LABELS } from "@shared/wording"
import { OutcomeIcon } from "@/components/chat/approval-card"
import { RequestDetails } from "@/components/chat/request-details"
import { Callout, EmptyState, Section } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Sheet, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { Spinner } from "@/components/ui/spinner"
import { useRemote } from "@/hooks/use-remote"
import { pastRequestsUrl } from "@/lib/actions"
import type { Failure } from "@/lib/api"
import { dayBucket, fullTime, plural, relTime } from "@/lib/format"
import { myWorkspaces } from "@/lib/perms"
import { useDb, useMe } from "@/lib/store"
import type { ApprovalKind, PastRequests as Found, ID, PastRequest, PastRequestDetail, RequestOutcome } from "@/lib/types"

const PAGE = 50
const MOST = 10_000
const LONGEST_SEARCH = 500
const TYPING_PAUSE_MS = 250
const FILTERS = ["q", "outcome", "type", "workspace", "by"] as const
type Filter = (typeof FILTERS)[number]
type Filters = Record<Filter, string>
type Shown = { filters: Filters; limit: number; openId: ID | null }

const TYPE_LABEL: Record<ApprovalKind, string> = {
  plan_to_execution: "Plans",
  add_credential: "Credentials",
  add_mcp_server: "Connectors",
  schedule_register: "New schedules",
  schedule_update: "Changes to schedules",
  web_site_register: "New web apps",
  web_site_update: "Changes to web apps",
  service_register: "New services",
  service_update: "Changes to services",
  rollback_to_plan: "Returns to Plan mode",
  classifier_override: "Safety check pauses",
}

function readFilters(params: URLSearchParams): Filters {
  const read = (key: Filter) => params.get(key) ?? ""
  const oneOf = (key: Filter, known: object) => (Object.hasOwn(known, read(key)) ? read(key) : "")
  return {
    q: read("q").slice(0, LONGEST_SEARCH),
    outcome: oneOf("outcome", REQUEST_OUTCOME_LABELS),
    type: oneOf("type", TYPE_LABEL),
    workspace: read("workspace"),
    by: /^\w{1,64}$/.test(read("by")) ? read("by") : "",
  }
}
const readShown = (params: URLSearchParams): Shown => ({
  filters: readFilters(params),
  limit: Math.min(MOST, Math.max(PAGE, parseInt(params.get("show") ?? "") || 0)),
  openId: params.get("request"),
})
const toParams = ({ filters, limit, openId }: Shown) =>
  Object.fromEntries(Object.entries({ ...filters, show: limit > PAGE ? String(limit) : "", request: openId ?? "" }).filter(([, value]) => value)) as Record<
    string,
    string
  >

const rowId = (id: ID) => `past-request-${id}`

function Failed({ failure, onRetry }: { failure: Failure; onRetry: () => void }) {
  return (
    <div role="alert">
      <Callout
        tone="rose"
        title="The past requests could not be loaded"
        action={
          <Button variant="outline" size="sm" onClick={onRetry}>
            Try again
          </Button>
        }
      >
        {failure.error}
      </Callout>
    </div>
  )
}

function Loading({ what }: { what: string }) {
  return (
    <p role="status" className="flex items-center justify-center gap-2 py-14 text-sm text-muted-foreground">
      <Spinner decorative className="size-4" /> Loading {what}…
    </p>
  )
}

function RequestRow({ request: r, onOpen }: { request: PastRequest; onOpen: () => void }) {
  return (
    <li>
      <button
        type="button"
        id={rowId(r.id)}
        aria-haspopup="dialog"
        onClick={onOpen}
        className="flex w-full items-start gap-3 px-4 py-3 text-left outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      >
        <span className="mt-0.5">
          <OutcomeIcon outcome={r.outcome} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-sm">
            <span className="font-medium">{r.title}</span>
            <span className="text-muted-foreground">
              {" "}
              · {r.outcomeText}
              {r.decidedBy && ` by ${r.decidedBy}`}
            </span>
          </span>
          {r.summary && <span className="block truncate text-sm">{r.summary}</span>}
          <span className="flex text-xs text-muted-foreground">
            <span className="shrink-0 whitespace-pre" title={fullTime(r.closedAt)}>
              {relTime(r.closedAt)} ·{" "}
            </span>
            <span className="min-w-0 truncate">
              {r.sessionTitle} · {r.workspaceName}
            </span>
          </span>
        </span>
        <ChevronRightIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
      </button>
    </li>
  )
}

function OpenRequest({ id, row }: { id: ID; row: PastRequest | undefined }) {
  const { data, failure, reload } = useRemote<PastRequestDetail>(`/api/approvals/${encodeURIComponent(id)}`)
  const r = data?.request ?? row
  const gone = failure?.code === "not_found"
  return (
    <>
      <SheetHeader>
        <SheetTitle className="flex items-center gap-2 pr-8">
          {r && !gone ? (
            <>
              <OutcomeIcon outcome={r.outcome} /> {r.title}
            </>
          ) : (
            "Past request"
          )}
        </SheetTitle>
        <SheetDescription>
          {gone
            ? "Its workspace was deleted, or you can't open it."
            : r
              ? `${r.outcomeText}${r.decidedBy ? ` by ${r.decidedBy}` : ""} · ${r.sessionTitle} · ${r.workspaceName}`
              : "What the agent asked for and what was decided."}
        </SheetDescription>
      </SheetHeader>
      <div
        tabIndex={0}
        role="region"
        aria-label="Request details"
        className="min-h-0 flex-1 overflow-y-auto outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
      >
        {data ? (
          <RequestDetails approval={data.approval} isScheduled={data.isScheduled} fullHeight />
        ) : gone ? null : failure ? (
          <div className="p-4">
            <Failed failure={failure} onRetry={reload} />
          </div>
        ) : (
          <Loading what="the request" />
        )}
      </div>
      {r && !gone && (
        <SheetFooter className="border-t">
          <Button asChild variant="outline">
            <Link to={`/w/${r.workspaceId}/s/${r.sessionId}?request=${r.id}`}>
              <MessageSquareIcon /> Show in the conversation
            </Link>
          </Button>
        </SheetFooter>
      )}
    </>
  )
}

function RequestSheet({ id, row, onClose, onClosed }: { id: ID | null; row: PastRequest | undefined; onClose: () => void; onClosed: (id: ID) => void }) {
  const [last, setLast] = React.useState({ id, row })
  if (id && (id !== last.id || (row && row !== last.row))) setLast({ id, row })
  return (
    <Sheet open={!!id} onOpenChange={(open) => !open && onClose()}>
      <SheetContent
        className="flex w-full flex-col gap-0 p-0 data-[side=right]:w-full data-[side=right]:sm:max-w-xl"
        onCloseAutoFocus={(e) => {
          e.preventDefault()
          if (last.id) onClosed(last.id)
        }}
      >
        {last.id && <OpenRequest key={last.id} id={last.id} row={last.row} />}
      </SheetContent>
    </Sheet>
  )
}

export function PastRequests() {
  const db = useDb()
  const me = useMe()
  const search = React.useRef<HTMLInputElement>(null)
  const [params, setParams] = useSearchParams()
  const navigation = useNavigationType()
  const navigate = useNavigate()
  const { state } = useLocation()
  const [shown, setShown] = React.useState(() => readShown(params))
  const [words, setWords] = React.useState(shown.filters.q)
  React.useEffect(() => {
    if (navigation !== "REPLACE") setShown(readShown(params))
  }, [params, navigation])
  const { limit, openId } = shown
  const workspaces = myWorkspaces(db, me)
  const filters = { ...shown.filters, workspace: workspaces.find((w) => w.id === shown.filters.workspace)?.id ?? "" }
  React.useEffect(() => {
    const timer = setTimeout(() => setWords(filters.q), filters.q.trim() ? TYPING_PAUSE_MS : 0)
    return () => clearTimeout(timer)
  }, [filters.q])

  const show = (next: Shown, options: Parameters<typeof setParams>[1]) => {
    setShown(next)
    setParams(toParams(next), options)
  }
  const open = (id: ID) => show({ ...shown, openId: id }, { state: { fromList: true } })
  const close = () => {
    if (!openId) return
    if ((state as { fromList?: boolean } | null)?.fromList) {
      setShown({ ...shown, openId: null })
      void navigate(-1)
    } else show({ ...shown, openId: null }, { replace: true })
  }
  const change = (next: Filters) => show({ ...shown, filters: next, limit: PAGE }, { replace: true })
  const clear = () => {
    change(readFilters(new URLSearchParams()))
    search.current?.focus()
  }

  const q = words.trim()
  const { data, failure, reload } = useRemote<Found>(
    pastRequestsUrl({
      q: q || undefined,
      outcome: (filters.outcome || undefined) as RequestOutcome | undefined,
      kind: (filters.type || undefined) as ApprovalKind | undefined,
      workspace_id: filters.workspace || undefined,
      decided_by: filters.by === "me" ? me.id : filters.by || undefined,
      limit: String(limit),
    }),
    { live: !q },
  )
  const [last, setLast] = React.useState(data)
  if (data && data !== last) setLast(data)
  const found = data ?? last
  const closedEarly = React.useRef<ID | null>(null)
  const focusRow = (id: ID) => {
    closedEarly.current = found ? null : id
    ;(document.getElementById(rowId(id)) ?? search.current)?.focus()
  }
  const focusClosedRow = React.useEffectEvent(() => {
    if (closedEarly.current && document.activeElement === document.body) focusRow(closedEarly.current)
    closedEarly.current = null
  })
  React.useEffect(() => {
    if (found) focusClosedRow()
  }, [found])
  const filtering = FILTERS.some((key) => filters[key].trim())
  const updating = !data || words !== filters.q
  const groups = [...new Set(found?.requests.map((r) => dayBucket(r.closedAt)))]

  const select = (key: Filter, label: string, any: string, options: [string, string][]) => (
    <NativeSelect size="sm" className="w-full sm:w-fit" aria-label={label} value={filters[key]} onChange={(e) => change({ ...filters, [key]: e.target.value })}>
      <NativeSelectOption value="">{any}</NativeSelectOption>
      {options.map(([id, text]) => (
        <NativeSelectOption key={id} value={id}>
          {text}
        </NativeSelectOption>
      ))}
    </NativeSelect>
  )

  return (
    <Section
      title="Past requests"
      description="What the agent asked for in your workspaces, what was approved or rejected, and who decided. Choose one to read it in full."
    >
      {failure && (
        <div className="mb-4">
          <Failed failure={failure} onRetry={reload} />
        </div>
      )}
      {!found ? (
        !failure && <Loading what="past requests" />
      ) : found.total === 0 ? (
        <EmptyState
          icon={<HistoryIcon />}
          title="No past requests yet"
          description="When you or someone in your workspaces approves or rejects a request from the agent, it is kept here."
        />
      ) : (
        <>
          <div className="relative mb-2">
            <SearchIcon className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
            <Input
              ref={search}
              type="search"
              aria-label="Search past requests"
              value={filters.q}
              maxLength={LONGEST_SEARCH}
              onChange={(e) => change({ ...filters, q: e.target.value })}
              placeholder="Search plans, commands, sessions, people…"
              className="pl-9"
            />
          </div>
          <div className="mb-4 grid grid-cols-2 items-center gap-1.5 sm:flex sm:flex-wrap">
            {select("outcome", "Outcome", "Any outcome", Object.entries(REQUEST_OUTCOME_LABELS))}
            {select("type", "Type of request", "All types", Object.entries(TYPE_LABEL))}
            {workspaces.length > 1 &&
              select(
                "workspace",
                "Workspace",
                "All workspaces",
                workspaces.map((w) => [w.id, w.name]),
              )}
            {select("by", "Decided by", "By anyone", [
              ["me", "You decided"],
              ...found.deciders.filter((u) => u.id !== me.id).map((u): [string, string] => [u.id, `${u.username} decided`]),
            ])}
            {filtering && (
              <Button variant="ghost" size="sm" className="justify-self-start" onClick={clear}>
                Clear filters
              </Button>
            )}
            <p role="status" className="col-start-2 text-right text-xs text-muted-foreground sm:ml-auto">
              {filtering ? `${found.matching} of ${plural(found.total, "request")}` : plural(found.total, "request")}
            </p>
          </div>
          <div aria-busy={updating} className={cn("transition-opacity", updating && !failure && "opacity-60 delay-300")}>
            {found.matching === 0 ? (
              <EmptyState icon={<SearchIcon />} title="No matching requests" description="Try other words, or clear the filters." />
            ) : (
              groups.map((group) => (
                <section key={group} aria-label={group} className="mb-5">
                  <h3 className="mb-1.5 text-xs font-medium text-muted-foreground">{group}</h3>
                  <ul className="divide-y overflow-hidden rounded-xl border bg-card">
                    {found.requests
                      .filter((r) => dayBucket(r.closedAt) === group)
                      .map((r) => (
                        <RequestRow key={r.id} request={r} onOpen={() => open(r.id)} />
                      ))}
                  </ul>
                </section>
              ))
            )}
            {found.matching > found.requests.length && limit < MOST && (
              <div className="text-center">
                <Button variant="outline" size="sm" onClick={() => show({ ...shown, limit: Math.min(MOST, limit + PAGE) }, { replace: true })}>
                  Show {Math.min(PAGE, found.matching - found.requests.length)} more
                </Button>
              </div>
            )}
          </div>
        </>
      )}
      <RequestSheet id={openId} row={found?.requests.find((r) => r.id === openId)} onClose={close} onClosed={focusRow} />
    </Section>
  )
}
