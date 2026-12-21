import {
  CableIcon,
  ContainerIcon,
  DownloadIcon,
  HardDriveIcon,
  PencilIcon,
  PlusIcon,
  PowerIcon,
  RotateCwIcon,
  ScrollTextIcon,
  SlidersHorizontalIcon,
  Trash2Icon,
  TriangleAlertIcon,
} from "lucide-react"
import * as React from "react"
import { Link } from "react-router"

import { SERVICE_FIELD_LABELS, serviceAddresses, serviceHost } from "@shared/services"
import { MAX_LOG_LINES } from "@shared/web"
import { notRestartedText, serviceErrorText } from "@shared/wording"
import { FormDialog, useEdit } from "@/components/editors"
import { LogPanel, useStateChanges } from "@/components/sandbox"
import { confirmTurnOff, ServiceForm } from "@/components/service-form"
import { Callout, CopyButton, CopyField, EmptyState, Mono, Pill, RowButton, RowMenu, toastResult, UnavailableMenuItem, type Tone } from "@/components/shared"
import { OpensslFallback, useSshRoute } from "@/components/ssh"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu"
import { Spinner } from "@/components/ui/spinner"
import { useBusy } from "@/hooks/use-busy"
import { deleteService, deleteVolume, restartService, setServiceEnabled, updateServiceImage } from "@/lib/actions"
import { bytes, fullTime, listAnd, mb, plural, relTime } from "@/lib/format"
import { isWorkspaceAdmin } from "@/lib/perms"
import {
  canUpdateService,
  firstDownload,
  hasCrashed,
  lostData,
  newServiceProblem,
  SERVICE_STATE_LABEL,
  serviceSandboxOf,
  servicesOf,
  servicesOn,
  serviceState,
  shortDigest,
  volumeName,
  volumesOf,
  volumeUsers,
  type ServiceState,
} from "@/lib/services"
import { sshSnippets, type SshRoute } from "@/lib/ssh"
import { confirm, useDb, useMe } from "@/lib/store"
import { toast, withPending } from "@/lib/toast"
import type { ContainerService, ID, RequestedItem, ServiceSpec, ServiceVolume, Snapshot, SshServer, Workspace } from "@/lib/types"

const STATE_TONE: Record<ServiceState, Tone> = {
  off: "neutral",
  feature_off: "neutral",
  stopped: "amber",
  starting: "sky",
  updating: "sky",
  running: "emerald",
  crash_loop: "rose",
  pull_failed: "rose",
}

function ServiceStatePill({ state }: { state: ServiceState }) {
  return (
    <Pill tone={STATE_TONE[state]} icon={state === "starting" || state === "updating" ? <Spinner decorative className="size-3" /> : undefined}>
      {SERVICE_STATE_LABEL[state]}
    </Pill>
  )
}

const RESTART_BLOCKED: Partial<Record<ServiceState, string>> = {
  off: "The service is turned off.",
  feature_off: "Container services are turned off on this server.",
  stopped: "The service sandbox is stopped.",
  updating: "An update is in progress.",
}

const restartBlocked = (db: Snapshot, service: ContainerService) =>
  firstDownload(db, service) ? "Its image is still being downloaded." : RESTART_BLOCKED[serviceState(db, service)]

async function restartWithToast(service: ContainerService) {
  const lost = service.process ? lostData([service]) : ""
  if (lost && !(await confirm({ title: `Restart ${service.name}?`, description: `It is unavailable for a short time.${lost}`, confirmText: "Restart" }))) return
  const r = await withPending(`Restarting ${service.name}…`, restartService(service))
  if (!toastResult(r)) return
  const { process, lastError } = r.value
  const state = process?.state
  if (lastError === "image_pull_failed") toast.error(`${notRestartedText(service.name, process)} Check its logs.`)
  else if (state === "running") toast.success(`${service.name} restarted`)
  else if (state === "updating") toast.message(`${service.name} is still downloading its image. It restarts when the download has finished.`)
  else if (state === "starting") toast.message(`${service.name} restarted but isn't ready yet. If it doesn't come up, check its logs.`)
  else toast.error(`${service.name} didn't start again. Check its logs.`)
}

function ServiceLogs({ service }: { service: ContainerService }) {
  const db = useDb()
  const id = React.useId()
  const [busy, run] = useBusy()
  const state = serviceState(db, service)
  const blocked = restartBlocked(db, service)
  return (
    <>
      <DialogHeader>
        <DialogTitle className="flex flex-wrap items-center gap-2">
          Logs of {service.name} <ServiceStatePill state={state} />
        </DialogTitle>
        <DialogDescription>
          What the container printed, newest at the bottom. Values of secret credentials are hidden. The last {MAX_LOG_LINES.toLocaleString("en")} lines are
          kept until hortus restarts.
        </DialogDescription>
      </DialogHeader>
      <LogPanel name={service.name} path={`/api/workspaces/${service.workspaceId}/services/${service.id}/logs`}>
        <Button
          variant="outline"
          size="sm"
          aria-busy={busy}
          aria-describedby={blocked ? `${id}-blocked` : undefined}
          aria-disabled={!!blocked || undefined}
          className="aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          onClick={() => blocked || void run(() => restartWithToast(service))}
        >
          <RotateCwIcon /> Restart service
        </Button>
        {blocked && (
          <span id={`${id}-blocked`} className="text-xs text-muted-foreground">
            {blocked}
          </span>
        )}
      </LogPanel>
    </>
  )
}

export function ServiceDetails({
  service,
  past,
}: {
  service: ServiceSpec
  past?: { items: RequestedItem[]; asked: ServiceSpec; changed: (keyof ServiceSpec)[] }
}) {
  const db = useDb()
  const known = [...(past?.items ?? []), ...db.credentials, ...db.serviceVolumes]
  const credential = (id: ID) =>
    known.find((x) => x.id === id)?.name ?? (past ? "a credential that was deleted or is hidden from you" : "a credential you can't see")
  const mono = (lines: string[]) =>
    lines.map((line) => (
      <span key={line} className="block font-mono text-[0.8125rem] break-all">
        {line}
      </span>
    ))
  const rows: { key: keyof ServiceSpec; label: string; value: (s: ServiceSpec) => React.ReactNode }[] = [
    { key: "name", label: SERVICE_FIELD_LABELS.name, value: (s) => mono([s.name]) },
    { key: "image", label: SERVICE_FIELD_LABELS.image, value: (s) => mono([s.image]) },
    {
      key: "registryCredentialId",
      label: SERVICE_FIELD_LABELS.registry,
      value: (s) => (s.registryCredentialId ? credential(s.registryCredentialId) : "None (public image)"),
    },
    { key: "ports", label: "Address", value: (s) => (s.ports.length ? mono(serviceAddresses(s)) : "Accepts no connections") },
    {
      key: "mounts",
      label: SERVICE_FIELD_LABELS.mounts,
      value: (s) =>
        s.mounts.length
          ? mono(s.mounts.map((m) => `${volumeName(known, m)}${m.volumeId ? "" : " (new)"} at ${m.mountPath}${m.readOnly ? " (read-only)" : ""}`))
          : "None. Its data is temporary.",
    },
    { key: "env", label: SERVICE_FIELD_LABELS.env, value: (s) => (s.env.length ? mono(s.env.map((e) => `${e.key}=${e.value}`)) : "None") },
    { key: "credentialIds", label: SERVICE_FIELD_LABELS.credentials, value: (s) => s.credentialIds.map(credential).join(", ") || "None" },
    { key: "command", label: SERVICE_FIELD_LABELS.command, value: (s) => (s.command ? mono([s.command]) : "Default of the image") },
    { key: "entrypoint", label: SERVICE_FIELD_LABELS.entrypoint, value: (s) => (s.entrypoint ? mono([s.entrypoint]) : "Default of the image") },
    { key: "healthcheck", label: SERVICE_FIELD_LABELS.healthcheck, value: (s) => (s.healthcheck ? mono([s.healthcheck]) : "None") },
    { key: "memoryMb", label: SERVICE_FIELD_LABELS.memory, value: (s) => (s.memoryMb ? mb(s.memoryMb) : "None") },
    { key: "stopGraceS", label: SERVICE_FIELD_LABELS.grace, value: (s) => plural(s.stopGraceS, "second") },
  ]
  return (
    <dl className="divide-y text-sm">
      {rows.map(({ key, label, value }) => (
        <div key={key} className="grid gap-x-4 gap-y-0.5 py-2.5 sm:grid-cols-[11rem_1fr]">
          <dt className="text-muted-foreground">{label}</dt>
          <dd className="min-w-0">
            {value(service)}
            {past?.changed.includes(key) && <div className="mt-0.5 text-xs text-muted-foreground">The agent asked for: {value(past.asked)}</div>}
          </dd>
        </div>
      ))}
    </dl>
  )
}

const NOT_CONNECTABLE: Partial<Record<ServiceState, string>> = {
  off: "This service is turned off, so nothing can connect until a Workspace Admin turns it on.",
  feature_off: "Container services are turned off on this hortus server, so nothing can connect.",
  stopped: "The service sandbox is stopped, so nothing can connect until a Workspace Admin starts it.",
  starting: "This service is still starting. Connections fail until it's running.",
  crash_loop: "This service keeps crashing, so nothing can connect. Check its logs.",
  pull_failed: "The image of this service could not be downloaded, so nothing can connect. Check its logs.",
}

function localPorts(ports: number[]): number[] {
  const used = new Set(ports)
  return ports.map((port) => {
    if (port >= 1024) return port
    let local = port + 8000
    while (used.has(local)) local++
    used.add(local)
    return local
  })
}

function Tunnels({ service, server, w }: { service: ContainerService; server: SshServer; w: Workspace }) {
  const { route, openssl, picker, authorityNote } = useSshRoute(server)
  const local = localPorts(service.ports)
  const commands = (via: SshRoute) =>
    service.ports.map((port, i) => (
      <CopyField
        key={port}
        value={sshSnippets(via, w).ssh.replace(/^ssh/, `ssh -N -L ${local[i]}:${serviceHost(service.name)}:${port}`)}
        label={`Copy SSH tunnel for port ${port}`}
      />
    ))
  return (
    <>
      {picker && <div>{picker}</div>}
      {authorityNote}
      <p className="text-xs text-muted-foreground">
        Run this and leave it open, then connect your database tool to <Mono>{`localhost:${local[0]}`}</Mono>. You need an{" "}
        <Link className="underline underline-offset-2" to="/settings/ssh-keys">
          SSH key
        </Link>{" "}
        in hortus
        {openssl && (
          <>
            {" "}
            and the <Mono>hortus</Mono> command on your computer
          </>
        )}
        .
      </p>
      {commands(route)}
      {openssl && <OpensslFallback>{commands(openssl)}</OpensslFallback>}
    </>
  )
}

function ConnectInfo({ service, w }: { service: ContainerService; w: Workspace }) {
  const db = useDb()
  const server = w.sshEnabled ? db.ssh : null
  const unreachable = NOT_CONNECTABLE[serviceState(db, service)]
  return (
    <>
      <DialogHeader>
        <DialogTitle>Connect to {service.name}</DialogTitle>
        <DialogDescription>The service isn't reachable from the internet. Only this workspace can connect to it.</DialogDescription>
      </DialogHeader>
      {unreachable && service.ports.length > 0 && (
        <Callout tone="amber" icon={<TriangleAlertIcon />}>
          {unreachable}
        </Callout>
      )}
      {service.ports.length === 0 ? (
        <p className="text-sm text-muted-foreground">This service has no ports, so nothing can connect to it. A Workspace Admin can add one in its settings.</p>
      ) : (
        <div className="space-y-5">
          <section className="space-y-2">
            <h3 className="text-sm font-medium">From this workspace</h3>
            <p className="text-xs text-muted-foreground">
              Use this address in web apps, in Execution sessions, over SSH and in command checks of schedules. Plan sessions can't connect to services.
            </p>
            {serviceAddresses(service).map((address) => (
              <CopyField key={address} value={address} label={`Copy ${address}`} />
            ))}
          </section>
          <section className="space-y-2">
            <h3 className="text-sm font-medium">From your own computer</h3>
            {server ? (
              <Tunnels service={service} server={server} w={w} />
            ) : (
              <p className="text-xs text-muted-foreground">
                {server === null && w.sshEnabled
                  ? "This needs SSH, which is turned off on this hortus server."
                  : "This needs SSH, which a Workspace Admin turned off for this workspace."}
              </p>
            )}
          </section>
        </div>
      )}
    </>
  )
}

const updateConfirm = (s: ContainerService) =>
  confirm({
    title: `Update the image of ${s.name}?`,
    description: `${
      !s.process || hasCrashed(s)
        ? `hortus downloads the newest ${s.image} and starts the service with it.`
        : `hortus downloads the newest ${s.image} while the current version keeps running, then switches over. The service is unavailable for a few seconds during the switch.`
    }${s.mounts.length ? " Its volumes are kept." : s.process ? lostData([s]) : ""} If the download fails, nothing changes.`,
    confirmText: "Update image",
  })

function ServiceRow({
  service,
  w,
  onEdit,
  onView,
  onLogs,
  onConnect,
}: {
  service: ContainerService
  w: Workspace
  onEdit: () => void
  onView: () => void
  onLogs: () => void
  onConnect: () => void
}) {
  const db = useDb()
  const me = useMe()
  const [, run] = useBusy()
  const admin = isWorkspaceAdmin(db, me, w)
  const on = servicesOn(db)
  const state = serviceState(db, service)
  const blocked = restartBlocked(db, service)
  const sandboxRunning = serviceSandboxOf(db, w.id)?.status === "running"
  const credentials = service.credentialIds.map((id) => db.credentials.find((c) => c.id === id)?.name ?? "a credential you can't see")
  const addresses = serviceAddresses(service)

  const setEnabled = (next: boolean) =>
    run(async () => {
      if (!next && !(await confirmTurnOff(service))) return
      const change = setServiceEnabled(service, next)
      if (next) toastResult(await withPending(`Turning on ${service.name}…`, change), `Turned on ${service.name}. It's starting…`)
      else toastResult(await change, "Turned off")
    })
  const update = () =>
    run(async () => {
      if (await updateConfirm(service))
        toastResult(await withPending(`Updating ${service.name}…`, updateServiceImage(service)), `Downloading the newest image of ${service.name}…`)
    })
  const remove = () =>
    run(async () => {
      const kept = service.mounts.map((m) => volumeName(db.serviceVolumes, m))
      const ok = await confirm({
        title: `Delete ${service.name}?`,
        description: (
          <>
            <p>The service stops and its address, settings and logs are deleted.</p>
            <p>
              {kept.length
                ? `Its ${kept.length === 1 ? "volume" : "volumes"} ${listAnd(kept)} ${kept.length === 1 ? "is" : "are"} kept, so you can use the data in another service. Delete ${kept.length === 1 ? "it" : "them"} under Volumes when you no longer need ${kept.length === 1 ? "it" : "them"}.`
                : "It has no volumes, so everything it stored is lost."}
            </p>
          </>
        ),
        confirmText: "Delete service",
        destructive: true,
      })
      if (ok) toastResult(await deleteService(service), "Service deleted")
    })

  return (
    <li className="flex flex-wrap items-start gap-3 px-4 py-3">
      <ContainerIcon className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
      <div className="min-w-0 flex-1 basis-60">
        <p className="flex flex-wrap items-center gap-1.5 text-sm font-medium">
          <span className="break-all">{service.name}</span>
          <ServiceStatePill state={state} />
        </p>
        {addresses.map((address) => (
          <span key={address} className="mt-0.5 flex max-w-full items-center gap-0.5">
            <span className="font-mono text-xs break-all">{address}</span>
            <CopyButton text={address} label={`Copy ${address}`} className="size-6" />
          </span>
        ))}
        {addresses.length === 0 && <p className="mt-0.5 text-xs text-muted-foreground">Accepts no connections</p>}
        <p className="mt-0.5 text-xs break-all text-muted-foreground">
          Image <span className="font-mono">{service.image}</span>
          {service.resolvedDigest && (
            <span title={service.resolvedDigest}>
              {" "}
              · image ID <span className="font-mono">{shortDigest(service.resolvedDigest)}</span>
            </span>
          )}
        </p>
        <p className="mt-1 flex flex-wrap items-center gap-1.5">
          {service.mounts.map((m) => (
            <Pill key={m.volumeId} icon={<HardDriveIcon className="shrink-0" aria-hidden />} className="h-auto min-h-5 max-w-full shrink py-0.5">
              <span className="break-all whitespace-normal">
                {volumeName(db.serviceVolumes, m)} <span className="font-mono font-normal text-muted-foreground">{m.mountPath}</span>
                {m.readOnly && " (read-only)"}
              </span>
            </Pill>
          ))}
          {service.mounts.length === 0 && <Pill tone="amber">Temporary data</Pill>}
        </p>
        {credentials.length > 0 && <p className="mt-1 text-xs text-muted-foreground">Credentials: {credentials.join(", ")}</p>}
        {sandboxRunning && firstDownload(db, service) && (
          <p className="mt-1 text-xs text-muted-foreground">Downloading its image. The service starts afterwards.</p>
        )}
        {state === "updating" && (
          <p className="mt-1 text-xs text-muted-foreground">
            {hasCrashed(service)
              ? "Downloading the new image. The service starts with it afterwards."
              : "Downloading the new image. The current version keeps running until then."}
          </p>
        )}
        {state === "crash_loop" && (
          <p className="mt-1 text-xs text-rose-700 dark:text-rose-300">
            The service keeps exiting{service.process?.exitCode != null ? ` (exit code ${service.process.exitCode})` : ""}, so hortus stopped restarting it.
            Check the logs, fix the problem, then restart it.
          </p>
        )}
        {service.lastError && state !== "updating" && <p className="mt-1 text-xs text-amber-800 dark:text-amber-300">{serviceErrorText(service.lastError)}</p>}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <RowButton variant="outline" size="sm" aria-label={`Connect to ${service.name}`} onClick={onConnect}>
          <CableIcon /> Connect
        </RowButton>
        <Button variant="outline" size="sm" aria-label={`Logs of ${service.name}`} onClick={onLogs}>
          <ScrollTextIcon /> Logs
        </Button>
        <RowMenu label={`Actions for ${service.name}`}>
          {blocked ? (
            <UnavailableMenuItem why={blocked}>
              <RotateCwIcon /> Restart service
            </UnavailableMenuItem>
          ) : (
            <DropdownMenuItem onSelect={() => void run(() => restartWithToast(service))}>
              <RotateCwIcon /> Restart service
            </DropdownMenuItem>
          )}
          {!(admin && on) && (
            <DropdownMenuItem onSelect={onView}>
              <SlidersHorizontalIcon /> View settings
            </DropdownMenuItem>
          )}
          {admin && (
            <>
              {on &&
                (canUpdateService(state) ? (
                  <DropdownMenuItem onSelect={() => void update()}>
                    <DownloadIcon /> Update image
                  </DropdownMenuItem>
                ) : (
                  <UnavailableMenuItem
                    why={state === "updating" ? "An update is in progress." : state === "off" ? "Turn the service on first." : "Only while the service runs."}
                  >
                    <DownloadIcon /> Update image
                  </UnavailableMenuItem>
                ))}
              <DropdownMenuSeparator />
              {on && (
                <DropdownMenuItem onSelect={onEdit}>
                  <PencilIcon /> Edit
                </DropdownMenuItem>
              )}
              {(service.enabled || on) && (
                <DropdownMenuItem onSelect={() => void setEnabled(!service.enabled)}>
                  <PowerIcon /> {service.enabled ? "Turn off" : "Turn on"}
                </DropdownMenuItem>
              )}
              <DropdownMenuItem variant="destructive" onSelect={() => void remove()}>
                <Trash2Icon /> Delete
              </DropdownMenuItem>
            </>
          )}
        </RowMenu>
      </div>
    </li>
  )
}

export function ServicesList({ w }: { w: Workspace }) {
  const db = useDb()
  const me = useMe()
  const edit = useEdit<ContainerService>()
  const [logsOf, setLogsOf] = React.useState<ID | null>(null)
  const [connectTo, setConnectTo] = React.useState<ID | null>(null)
  const [viewing, setViewing] = React.useState<ID | null>(null)
  const admin = isWorkspaceAdmin(db, me, w)
  const on = servicesOn(db)
  const services = servicesOf(db, w.id)
  const changes = useStateChanges(services.map((s) => [s.id, `${s.name}: ${SERVICE_STATE_LABEL[serviceState(db, s)]}.`]))
  const full = newServiceProblem(db, w)
  const logs = services.find((s) => s.id === logsOf)
  const connect = services.find((s) => s.id === connectTo)
  const view = services.find((s) => s.id === viewing)
  const add = admin && on && (
    <Button onClick={() => edit.open()} disabled={!!full} aria-describedby={full ? `services-full-${w.id}` : undefined}>
      <PlusIcon /> New service
    </Button>
  )
  return (
    <>
      {services.length === 0 ? (
        <EmptyState
          icon={<ContainerIcon />}
          title="No services yet"
          description={
            !on
              ? undefined
              : admin
                ? "Add a database, cache or other container here, or ask the agent in a session to set one up."
                : "Ask the agent in a session to set up a database or cache. A Workspace Admin approves it."
          }
          action={add || undefined}
        />
      ) : (
        <>
          {add && (
            <div className="mb-3 flex flex-wrap items-center justify-end gap-x-3 gap-y-1">
              {full && (
                <p id={`services-full-${w.id}`} className="text-xs text-muted-foreground">
                  {full}
                </p>
              )}
              {add}
            </div>
          )}
          <p role="status" className="sr-only">
            {changes}
          </p>
          <ul className="divide-y rounded-xl border bg-card">
            {services.map((s) => (
              <ServiceRow
                key={s.id}
                service={s}
                w={w}
                onEdit={() => edit.open(s)}
                onView={() => setViewing(s.id)}
                onLogs={() => setLogsOf(s.id)}
                onConnect={() => setConnectTo(s.id)}
              />
            ))}
          </ul>
          {!admin && on && (
            <p className="mt-2 text-xs text-muted-foreground">
              Only Workspace Admins can add, change, update or turn off services. Anyone in the workspace can connect to them, restart them and read their logs.
            </p>
          )}
        </>
      )}
      <FormDialog {...edit.dialog}>
        <ServiceForm w={w} service={edit.item} onDone={edit.close} />
      </FormDialog>
      <Dialog open={!!logs} onOpenChange={(open) => !open && setLogsOf(null)}>
        <DialogContent className="sm:max-w-3xl">{logs && <ServiceLogs service={logs} />}</DialogContent>
      </Dialog>
      <Dialog open={!!connect} onOpenChange={(open) => !open && setConnectTo(null)}>
        <DialogContent
          className="sm:max-w-xl"
          onOpenAutoFocus={(e) => {
            e.preventDefault()
            if (e.target instanceof HTMLElement) e.target.focus()
          }}
        >
          {connect && <ConnectInfo service={connect} w={w} />}
        </DialogContent>
      </Dialog>
      <Dialog open={!!view} onOpenChange={(open) => !open && setViewing(null)}>
        <DialogContent className="flex max-h-[92svh] flex-col gap-0 p-0 sm:max-w-xl">
          {view && (
            <>
              <DialogHeader className="border-b px-5 py-4">
                <DialogTitle>Settings of {view.name}</DialogTitle>
                <DialogDescription>
                  {admin ? "These can't be changed while container services are turned off on this server." : "Only Workspace Admins can change these."}
                </DialogDescription>
              </DialogHeader>
              <div
                tabIndex={0}
                role="group"
                aria-label={`Settings of ${view.name}`}
                className="min-h-0 flex-1 overflow-y-auto rounded-b-xl px-5 py-1 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
              >
                <ServiceDetails service={view} />
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>
    </>
  )
}

export function VolumesList({ w }: { w: Workspace }) {
  const db = useDb()
  const me = useMe()
  const [, run] = useBusy()
  const admin = isWorkspaceAdmin(db, me, w)
  const volumes = volumesOf(db, w.id)
  const running = serviceSandboxOf(db, w.id)?.status === "running"
  const remove = (v: ServiceVolume) =>
    run(async () => {
      const ok = await confirm({
        title: `Delete volume ${v.name}?`,
        description: (
          <>
            <p>Everything in it{v.lastServiceName ? `, last used by the service ${v.lastServiceName},` : ""} is permanently deleted. hortus keeps no copy.</p>
            <p>This cannot be undone.</p>
          </>
        ),
        confirmText: "Delete volume",
        destructive: true,
        requireText: v.name,
      })
      if (ok) toastResult(await withPending(`Deleting ${v.name}…`, deleteVolume(v)), "Volume deleted")
    })
  if (!volumes.length)
    return (
      <EmptyState
        icon={<HardDriveIcon />}
        title="No volumes yet"
        description="Volumes keep a service's data when it restarts. Add one while creating or editing a service."
      />
    )
  return (
    <>
      <ul className="divide-y rounded-xl border bg-card">
        {volumes.map((v) => {
          const users = volumeUsers(db, v.id)
          const why = users.length
            ? `${listAnd(users.map((u) => u.service.name))} ${users.length === 1 ? "uses" : "use"} it. Remove it from the service first.`
            : null
          return (
            <li key={v.id} className="flex items-center gap-3 px-4 py-3">
              <HardDriveIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
              <div className="min-w-0 flex-1">
                <p className="flex flex-wrap items-center gap-1.5 text-sm font-medium">
                  <span className="break-all">{v.name}</span>
                  {users.length ? <Pill tone="emerald">In use</Pill> : <Pill>Not in use</Pill>}
                </p>
                <p className="text-xs break-words text-muted-foreground">
                  {users.length
                    ? `Used by ${listAnd(users.map((u) => `${u.service.name} at ${u.mount.mountPath}${u.mount.readOnly ? " (read-only)" : ""}`))}`
                    : v.lastServiceName
                      ? `Last used by ${v.lastServiceName}`
                      : "Never used"}{" "}
                  · <span title={fullTime(v.created)}>created {relTime(v.created)}</span>
                </p>
              </div>
              <span className="shrink-0 text-[0.8125rem] text-muted-foreground tabular-nums">
                {v.sizeBytes !== null ? bytes(v.sizeBytes) : running ? "Measuring…" : "Size unknown"}
              </span>
              {admin && (
                <RowMenu label={`Actions for volume ${v.name}`}>
                  {why ? (
                    <UnavailableMenuItem why={why}>
                      <Trash2Icon /> Delete volume
                    </UnavailableMenuItem>
                  ) : (
                    <DropdownMenuItem variant="destructive" onSelect={() => void remove(v)}>
                      <Trash2Icon /> Delete volume
                    </DropdownMenuItem>
                  )}
                </RowMenu>
              )}
            </li>
          )
        })}
      </ul>
      {!running && <p className="mt-2 text-xs text-muted-foreground">Sizes are measured while the service sandbox runs.</p>}
    </>
  )
}
