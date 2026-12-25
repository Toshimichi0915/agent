import { CopyButton } from "@/components/shared"

export function DnsRecordRow({ type, name, value, note }: { type: string; name: string; value: string; note?: React.ReactNode }) {
  return (
    <li className="grid grid-cols-[3.75rem_minmax(0,1fr)] gap-x-3 gap-y-1.5 px-3 py-2.5 text-xs sm:grid-cols-[3.75rem_minmax(0,1fr)_minmax(0,1.25fr)] sm:items-center">
      <div>
        <span className="sr-only">Record type: </span>
        <span className="inline-flex rounded bg-muted px-1.5 py-0.5 font-mono text-[0.6875rem] font-semibold">{type}</span>
      </div>
      <div className="flex min-w-0 items-center gap-1">
        <span className="shrink-0 text-muted-foreground sm:sr-only">Host: </span>
        <span className="min-w-0 flex-1 font-mono break-all">{name}</span>
        <CopyButton text={name} label={`Copy ${type} host ${name}`} className="size-6" />
      </div>
      <div className="col-span-2 flex min-w-0 items-center gap-1 sm:col-span-1">
        <span className="shrink-0 text-muted-foreground sm:sr-only">Value: </span>
        <span className="min-w-0 flex-1 font-mono break-all text-foreground">{value}</span>
        <CopyButton text={value} label={`Copy ${type} value ${value}`} className="size-6" />
      </div>
      {note && <p className="col-span-full text-[0.6875rem] [overflow-wrap:anywhere] text-muted-foreground">{note}</p>}
    </li>
  )
}

export function DnsRecordHeader() {
  return (
    <div
      aria-hidden
      className="hidden grid-cols-[3.75rem_minmax(0,1fr)_minmax(0,1.25fr)] gap-3 border-b bg-muted/40 px-3 py-1.5 text-[0.6875rem] font-semibold tracking-wide text-muted-foreground uppercase sm:grid"
    >
      <span>Type</span>
      <span>Name / Host</span>
      <span>Value / Target</span>
    </div>
  )
}
