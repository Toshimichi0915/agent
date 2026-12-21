import { BellIcon, CircleAlertIcon, CircleCheckIcon, PencilIcon, PlusIcon, SendIcon, Trash2Icon, WebhookIcon } from "lucide-react"
import * as React from "react"

import { DialogForm, EventsPicker, FieldBlock, FormDialog, STORED_PLACEHOLDER, useEdit } from "@/components/editors"
import { Callout, EmptyState, Pill, PLATFORM_NAME, RowMenu, Section, toastResult } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Spinner } from "@/components/ui/spinner"
import { Switch } from "@/components/ui/switch"
import { useBusy } from "@/hooks/use-busy"
import { createNotificationChannel, deleteNotificationChannel, testNotificationChannel, updateNotificationChannel } from "@/lib/actions"
import { ACTIONABLE_EVENTS, ALL_EVENTS, summarizeEvents } from "@/lib/events"
import { confirm, useDb, useMe } from "@/lib/store"
import { toast } from "@/lib/toast"
import type { ID, NotificationChannel } from "@/lib/types"

type Kind = NotificationChannel["kind"]
type Owner = { ownerKind: NotificationChannel["ownerKind"]; ownerId: ID }

const KIND_LABEL: Record<Kind, string> = { webhook: "Webhook", slack_dm: "Slack DM", discord_dm: "Discord DM" }
const DM_PLATFORM = { slack_dm: "slack", discord_dm: "discord" } as const
const DM_KINDS = ["slack_dm", "discord_dm"] as const

function ChannelForm({ channel, ownerKind, ownerId, onDone }: Owner & { channel: NotificationChannel | null; onDone: () => void }) {
  const db = useDb()
  const me = useMe()
  const [kind, setKind] = React.useState<Kind>(channel?.kind ?? "webhook")
  const [label, setLabel] = React.useState(channel && channel.label !== KIND_LABEL[channel.kind] ? channel.label : "")
  const [url, setUrl] = React.useState("")
  const [events, setEvents] = React.useState(channel?.events ?? ALL_EVENTS)
  const platform = kind === "webhook" ? null : DM_PLATFORM[kind]
  const unavailable = (dm: (typeof DM_KINDS)[number]) =>
    !db.integrations.some((i) => i.platform === DM_PLATFORM[dm])
      ? "not connected by a System Admin yet"
      : db.notificationChannels.some((c) => c.ownerKind === "user" && c.kind === dm)
        ? "already added"
        : null
  const noun = ownerKind === "workspace" ? "workspace webhook" : "notification channel"

  return (
    <DialogForm
      title={channel ? `Edit ${channel.label}` : `Add ${noun}`}
      description="Notifications contain only the event type, the workspace name, the session title and a Console link — never the agent's output."
      submitLabel={channel ? "Save changes" : ownerKind === "workspace" ? "Add webhook" : "Add channel"}
      canSubmit={events.length > 0}
      save={() => {
        const body = { label, url: url.trim() || null, events, enabled: channel?.enabled ?? true }
        return channel
          ? updateNotificationChannel(channel.id, body)
          : createNotificationChannel({ ...body, ownerKind, workspaceId: ownerKind === "workspace" ? ownerId : null, kind })
      }}
      onSaved={() => {
        toast.success(channel ? "Channel updated" : "Channel added")
        onDone()
      }}
      onCancel={onDone}
    >
      {!channel && ownerKind === "user" && (
        <FieldBlock label="Type" htmlFor="ch-kind" hint="The type can't be changed later.">
          <NativeSelect
            id="ch-kind"
            className="w-full"
            value={kind}
            onChange={(e) => {
              const next = e.target.value as Kind
              setKind(next)
              setEvents(next === "webhook" ? ALL_EVENTS : ACTIONABLE_EVENTS)
            }}
          >
            <NativeSelectOption value="webhook">Webhook</NativeSelectOption>
            {DM_KINDS.map((dm) => (
              <NativeSelectOption key={dm} value={dm} disabled={!!unavailable(dm)}>
                {KIND_LABEL[dm]}
                {unavailable(dm) ? ` (${unavailable(dm)})` : ""}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </FieldBlock>
      )}
      {platform ? (
        me.externalIds[platform] ? (
          <Callout>
            Messages go to the {PLATFORM_NAME[platform]} account linked to your user (<span className="font-mono">{me.externalIds[platform]}</span>).
          </Callout>
        ) : (
          <Callout tone="amber" title={`Your ${PLATFORM_NAME[platform]} account isn't linked yet`}>
            Messages can't be delivered until a System Admin links your {PLATFORM_NAME[platform]} account to your user. You can save the channel now and use
            “Send test” once it is linked.
          </Callout>
        )
      ) : (
        <>
          <FieldBlock label="Label (optional)" htmlFor="ch-label" hint="Shown in this list so you can tell your webhooks apart.">
            <Input id="ch-label" value={label} maxLength={64} onChange={(e) => setLabel(e.target.value)} placeholder="ops-pager" />
          </FieldBlock>
          <FieldBlock
            label="Webhook URL"
            htmlFor="ch-url"
            hint={
              channel
                ? `Currently sends to ${channel.urlHost}. The full URL is stored encrypted and never shown again; leave this empty to keep it.`
                : "hortus sends a JSON POST and does not follow redirects. The URL is stored encrypted and never shown again; afterwards only its host is displayed."
            }
          >
            <Input
              id="ch-url"
              type="url"
              value={url}
              required={!channel}
              onChange={(e) => setUrl(e.target.value)}
              placeholder={channel ? STORED_PLACEHOLDER : "https://hooks.example.com/hortus"}
              className="font-mono text-[0.8125rem]"
              autoComplete="off"
            />
          </FieldBlock>
        </>
      )}
      <FieldBlock label="Events">
        <EventsPicker value={events} onChange={setEvents} />
      </FieldBlock>
    </DialogForm>
  )
}

function ChannelRow({ channel: c, onEdit }: { channel: NotificationChannel; onEdit: () => void }) {
  const db = useDb()
  const [busy, run] = useBusy()
  const [result, setResult] = React.useState<{ ok: boolean; text: string } | "sending" | null>(null)

  const setEnabled = (enabled: boolean) =>
    run(async () => {
      const r = await updateNotificationChannel(c.id, { label: c.label === KIND_LABEL[c.kind] ? "" : c.label, url: null, events: c.events, enabled })
      setResult(r.ok ? null : { ok: false, text: r.error })
      if (r.ok) toast.success(`${c.label} turned ${enabled ? "on" : "off"}`)
    })
  const test = () =>
    run(async () => {
      setResult("sending")
      const r = await testNotificationChannel(c.id)
      setResult(r.ok ? { ok: true, text: "Test notification delivered." } : { ok: false, text: `Test failed: ${r.error}` })
    })
  const remove = () =>
    run(async () => {
      if (
        await confirm({
          title: `Remove “${c.label}”?`,
          description: "Notifications will no longer be delivered to this channel. The Console inbox is not affected.",
          confirmText: "Remove channel",
          destructive: true,
        })
      )
        toastResult(await deleteNotificationChannel(c.id), "Channel removed")
    })

  return (
    <li className="px-4 py-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground [&_svg]:size-4">
          {c.kind === "webhook" ? <WebhookIcon /> : <SendIcon />}
        </div>
        <div className="min-w-0 flex-1 basis-40">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-sm font-medium">{c.label}</span>
            {c.label !== KIND_LABEL[c.kind] && <Pill>{KIND_LABEL[c.kind]}</Pill>}
            {!c.enabled && <Pill tone="amber">Turned off</Pill>}
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {summarizeEvents(c.events, db)}
            {c.urlHost && (
              <>
                {" · sends to "}
                <span className="font-mono">{c.urlHost}</span>
              </>
            )}
          </p>
        </div>
        <Button variant="outline" size="sm" aria-disabled={busy || undefined} aria-label={`Send test to ${c.label}`} onClick={() => void test()}>
          <SendIcon /> Send test
        </Button>
        <Switch checked={c.enabled} aria-disabled={busy || undefined} onCheckedChange={(v) => void setEnabled(v)} aria-label={`Deliver to ${c.label}`} />
        <RowMenu label={`Actions for ${c.label}`}>
          <DropdownMenuItem onSelect={onEdit}>
            <PencilIcon /> Edit
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onSelect={() => void remove()}>
            <Trash2Icon /> Remove
          </DropdownMenuItem>
        </RowMenu>
      </div>
      <p role="status" className="mt-1.5 flex items-start gap-1.5 pl-11 text-xs empty:mt-0 [&_svg]:mt-px [&_svg]:size-3.5 [&_svg]:shrink-0">
        {result === "sending" ? (
          <>
            <Spinner decorative /> Sending a test notification…
          </>
        ) : result?.ok ? (
          <>
            <CircleCheckIcon className="text-emerald-600 dark:text-emerald-400" /> {result.text}
          </>
        ) : result ? (
          <>
            <CircleAlertIcon className="text-destructive" /> <span className="text-destructive">{result.text}</span>
          </>
        ) : null}
      </p>
    </li>
  )
}

export function ChannelsManager({ ownerKind, ownerId, title, description }: Owner & { title: string; description: string }) {
  const db = useDb()
  const edit = useEdit<NotificationChannel>()
  const channels = db.notificationChannels.filter((c) => c.ownerKind === ownerKind && c.ownerId === ownerId)
  return (
    <Section
      title={title}
      description={description}
      actions={
        <Button variant="outline" onClick={() => edit.open()}>
          <PlusIcon /> {ownerKind === "workspace" ? "Add webhook" : "Add channel"}
        </Button>
      }
    >
      {channels.length === 0 ? (
        <EmptyState
          icon={<BellIcon />}
          title={ownerKind === "workspace" ? "No workspace webhooks" : "No external channels"}
          description="Notifications still appear in the Console inbox."
        />
      ) : (
        <ul className="divide-y rounded-xl border bg-card">
          {channels.map((c) => (
            <ChannelRow key={c.id} channel={c} onEdit={() => edit.open(c)} />
          ))}
        </ul>
      )}
      <FormDialog {...edit.dialog}>
        <ChannelForm channel={edit.item} ownerKind={ownerKind} ownerId={ownerId} onDone={edit.close} />
      </FormDialog>
    </Section>
  )
}
