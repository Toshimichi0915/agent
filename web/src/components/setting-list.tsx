import { cn } from "cn"
import { diffLines } from "diff"
import { CheckIcon, MinusIcon, PlusIcon } from "lucide-react"
import * as React from "react"

import { changedKeys } from "@shared/changes"
import { Pill } from "@/components/shared"
import { plural } from "@/lib/format"
import { changedRows, type SettingItem, type SettingRow, type SettingValue } from "@/lib/setting-rows"

const MONO = "font-mono text-[0.8125rem] break-all"
const LINES_AROUND_A_CHANGE = 2

function Value({ value, row }: { value: SettingValue; row: { none?: string; mono?: boolean } }) {
  if (value === null) return "Not used"
  if (typeof value === "string") return <span className={cn("break-words whitespace-pre-wrap", row.mono && MONO)}>{value}</span>
  if (!value.length) return row.none ?? "None"
  if (!row.mono) return value.map((item) => item.text).join(", ")
  return value.map((item) => (
    <span key={item.id} className={cn("block", MONO)}>
      {item.text}
    </span>
  ))
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-x-4 gap-y-0.5 py-2.5 sm:grid-cols-[11rem_1fr]">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </div>
  )
}

function AskedFor<S>({ row, asked, comparedWith }: { row: SettingRow<S>; asked: S; comparedWith: S }) {
  return (
    <div className="mt-0.5 text-xs text-muted-foreground">
      The agent asked for: <Value value={row.text(asked, comparedWith)} row={row} />
    </div>
  )
}

export function SettingList<S>({ rows, value, asked = value }: { rows: SettingRow<S>[]; value: S; asked?: S }) {
  const edited = changedRows(rows, asked, value).map(({ row }) => row)
  return (
    <dl className="divide-y text-sm">
      {rows
        .filter((row) => row.text(value, value) !== null || edited.includes(row))
        .map((row) => (
          <Row key={row.label} label={row.label}>
            <Value value={row.text(value, value)} row={row} />
            {edited.includes(row) && <AskedFor row={row} asked={asked} comparedWith={asked} />}
          </Row>
        ))}
    </dl>
  )
}

function ItemChanges({ from, to, mono }: { from: SettingItem[]; to: SettingItem[]; mono?: boolean }) {
  const has = (items: SettingItem[], item: SettingItem) => items.some((x) => x.id === item.id && x.text === item.text)
  const order = [...from, ...to].map((item) => item.id)
  const entries = [
    ...[
      ...from.filter((item) => !has(to, item)).map((item) => ({ item, tone: "rose" as const, icon: <MinusIcon />, note: item.removed ?? "Removed" })),
      ...to.filter((item) => !has(from, item)).map((item) => ({ item, tone: "emerald" as const, icon: <PlusIcon />, note: item.added ?? "Added" })),
    ].toSorted((a, b) => order.indexOf(a.item.id) - order.indexOf(b.item.id)),
    ...to.filter((item) => has(from, item)).map((item) => ({ item, tone: "neutral" as const, icon: <CheckIcon />, note: "Kept" })),
  ]
  return (
    <ul className="space-y-1">
      {entries.map(({ item, tone, icon, note }) => (
        <li key={`${note} ${item.id}`} className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <Pill tone={tone} icon={icon}>
            {note}
            <span className="sr-only">: </span>
          </Pill>
          <span className={cn("min-w-0 break-words", mono && MONO)}>{item.text}</span>
        </li>
      ))}
    </ul>
  )
}

function LineChanges({ from, to, label, applied }: { from: string; to: string; label: string; applied: boolean }) {
  const [addedText, removedText] = applied ? ["Added", "Removed"] : ["Asked to add", "Asked to remove"]
  const parts = diffLines(`${from}\n`, `${to}\n`)
  return (
    <div role="group" aria-label={`Changed lines of “${label}”`} tabIndex={0} className="max-h-96 overflow-y-auto rounded-lg border bg-background py-1.5">
      {parts.map(({ value, added, removed }, i) => {
        const lines = value.replace(/\n$/, "").split("\n")
        if (added || removed) {
          const Tag = added ? "ins" : "del"
          return (
            <Tag
              key={i}
              className={cn(
                "block px-3 break-words whitespace-pre-wrap no-underline",
                added ? "bg-emerald-500/12 text-emerald-900 dark:text-emerald-200" : "bg-rose-500/12 text-rose-900 dark:text-rose-200",
              )}
            >
              <span className="sr-only">{added ? addedText : removedText}: </span>
              {lines.map((line, n) => (
                <span key={n} className="block">
                  <span aria-hidden className="mr-2 inline-block w-2 select-none">
                    {added ? "+" : "−"}
                  </span>
                  {line}
                </span>
              ))}
            </Tag>
          )
        }
        const before = i ? lines.slice(0, LINES_AROUND_A_CHANGE) : []
        const after = i < parts.length - 1 ? lines.slice(Math.max(before.length, lines.length - LINES_AROUND_A_CHANGE)) : []
        const hidden = lines.length - before.length - after.length
        return (
          <div key={i} className="px-3 break-words whitespace-pre-wrap text-muted-foreground">
            {before.length > 0 && <div className="pl-4">{before.join("\n")}</div>}
            {hidden > 0 && <div className="py-0.5 text-xs">… {plural(hidden, "unchanged line")} …</div>}
            {after.length > 0 && <div className="pl-4">{after.join("\n")}</div>}
          </div>
        )
      })}
    </div>
  )
}

export function SettingChanges<S extends object>({
  rows,
  before,
  after,
  asked = after,
  labels: [beforeLabel, afterLabel],
  applied = true,
  none,
}: {
  rows: SettingRow<S>[]
  before: S
  after: S
  asked?: S
  labels: [before: string, after: string]
  applied?: boolean
  none: string
}) {
  const changes = changedRows(rows, before, after)
  const edited = changedRows(rows, asked, after).map(({ row }) => row)
  const undone = changedRows(rows, asked, after).filter(({ row }) => !changes.some((change) => change.row === row))
  const comparison = (row: SettingRow<S>, from: SettingValue, to: SettingValue) => {
    if (applied && Array.isArray(from) && Array.isArray(to)) return <ItemChanges from={from} to={to} mono={row.mono} />
    if (typeof from === "string" && typeof to === "string" && from && to && `${from}${to}`.includes("\n"))
      return <LineChanges from={from} to={to} label={row.label} applied={applied} />
    return (
      <>
        <div className="text-muted-foreground">
          <span className="mr-1.5 text-xs">{beforeLabel}:</span>
          <Value value={from} row={row} />
        </div>
        <div>
          <span className="mr-1.5 text-xs text-muted-foreground">{afterLabel}:</span>
          <span className="font-medium">
            <Value value={to} row={row} />
          </span>
        </div>
      </>
    )
  }
  return (
    <>
      {!changes.length && (
        <p className="text-sm text-muted-foreground">
          {changedKeys(before, after).length ? "The only differences are in settings that have no effect right now or that you can't see." : none}
        </p>
      )}
      <dl className="divide-y text-sm">
        {changes.map(({ row, from, to }) => (
          <Row key={row.label} label={row.label}>
            <div className="space-y-1">{comparison(row, from, to)}</div>
            {edited.includes(row) && <AskedFor row={row} asked={asked} comparedWith={before} />}
          </Row>
        ))}
        {undone.map(({ row, to }) => (
          <Row key={row.label} label={row.label}>
            <Value value={to} row={row} /> <span className="text-xs text-muted-foreground">(not changed)</span>
            <AskedFor row={row} asked={asked} comparedWith={before} />
          </Row>
        ))}
      </dl>
    </>
  )
}
