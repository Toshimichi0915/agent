import { ContainerIcon, ServerIcon, Trash2Icon } from "lucide-react"
import { Link } from "react-router"

import { ownerRestoredText, serviceErrorText } from "@shared/wording"
import { SandboxButtons } from "@/components/sandbox"
import { EmptyState, Pill, RowMenu, toastResult, UnavailableMenuItem, type Tone } from "@/components/shared"
import { DropdownMenuItem } from "@/components/ui/dropdown-menu"
import { Spinner } from "@/components/ui/spinner"
import { useBusy } from "@/hooks/use-busy"
import { pruneImages, resetServicesDisk, serviceSandbox } from "@/lib/actions"
import { bytes, listAnd, mb, plural, relTime } from "@/lib/format"
import { isMember, isSysAdmin, isWorkspaceAdmin, ownerLabel, restoredOwner } from "@/lib/perms"
import { enabledServices, holdsData, lostData, pruneProblem, resetProblem, serviceSandboxOf, servicesOn, volumesOf } from "@/lib/services"
import { confirm, useDb, useMe } from "@/lib/store"
import { toast, withPending } from "@/lib/toast"
import type { ServiceSandbox, Snapshot, Workspace } from "@/lib/types"

function sandboxSummary(db: Snapshot, w: Workspace, box: ServiceSandbox | undefined, on: number | null): { tone: Tone; label: string; detail: string } {
  if (box?.status === "maintenance")
    return { tone: "sky", label: "Cleaning up", detail: "Deleting volumes or images. The sandbox stops again by itself; services stay offline." }
  if (!servicesOn(db) && (!box || box.status === "stopped"))
    return { tone: "neutral", label: "Not running", detail: "It can't start while container services are turned off on this server." }
  if (!box || box.status === "stopped") {
    const restored = restoredOwner(db, w, box?.error)
    if (restored && on !== 0) return { tone: "amber", label: "Stopped", detail: ownerRestoredText(restored, "services") }
    if (box?.error && !restored) return { tone: "amber", label: "Stopped", detail: serviceErrorText(box.error) }
    return {
      tone: "neutral",
      label: "Not running",
      detail: on ? "Once a Workspace Admin starts it, the turned-on services come back." : "It starts by itself when a service is turned on.",
    }
  }
  if (box.status === "starting") return { tone: "sky", label: "Starting", detail: "Services are reachable once their images are downloaded." }
  return { tone: "emerald", label: "Running", detail: `Since ${relTime(box.since)}${on === null ? "" : ` · ${plural(on, "service")} turned on`}` }
}

const busyStatus = (box: ServiceSandbox | undefined) => box?.status === "starting" || box?.status === "maintenance"

function ServiceSandboxButtons({ w, box, named }: { w: Workspace; box: ServiceSandbox | undefined; named?: boolean }) {
  const db = useDb()
  const me = useMe()
  const admin = isWorkspaceAdmin(db, me, w)
  const mine = isMember(db, me, w) && !named
  const whose = mine ? "the service sandbox" : `the service sandbox of ${w.name}`
  const lost = lostData(enabledServices(db, w.id))
  if (box?.status === "maintenance") return null
  return (
    <SandboxButtons
      status={box?.status ?? "stopped"}
      name={mine ? undefined : whose}
      canStart={w.servicesOn > 0}
      onStart={admin ? async () => void toastResult(await withPending(`Starting ${whose}…`, serviceSandbox(w.id, "start")), "Starting…") : undefined}
      onRestart={async () => {
        const ok = await confirm({
          title: `Restart ${whose}?`,
          description: `Every service in it is unavailable for a short time. Data in volumes is kept.${lost} To restart a single service, use Restart service in its menu instead.`,
          confirmText: "Restart",
        })
        if (ok) toastResult(await withPending(`Shutting down ${whose}…`, serviceSandbox(w.id, "reboot")), "Restarting…")
      }}
      onStop={async () => {
        const ok = await confirm({
          title: `Stop ${whose}?`,
          description: `Every service in it goes offline and open connections close. Data in volumes is kept.${lost} The services stay turned on and come back when a Workspace Admin starts the sandbox again.${admin ? "" : " Its Workspace Admins are told that a System Admin stopped it."}`,
          confirmText: "Stop",
          destructive: true,
        })
        if (ok) toastResult(await withPending(`Stopping ${whose}…`, serviceSandbox(w.id, "stop")), "Service sandbox stopped")
      }}
    />
  )
}

export function ServiceSandboxPanel({ w }: { w: Workspace }) {
  const db = useDb()
  const me = useMe()
  const [, run] = useBusy()
  const box = serviceSandboxOf(db, w.id)
  const summary = sandboxSummary(db, w, box, w.servicesOn)
  const admin = isWorkspaceAdmin(db, me, w)
  const can = admin || isSysAdmin(me)
  const { cpus, memMb } = db.serviceSettings
  const pruneBlocked = pruneProblem(db, w)
  const resetBlocked = resetProblem(db, w)
  const force = holdsData(db, w)

  const prune = () =>
    run(async () => {
      const ok = await confirm({
        title: "Remove unused images?",
        description: "Frees disk space by removing old versions of images that no service uses. Services and volumes aren't touched.",
        confirmText: "Remove images",
      })
      if (!ok) return
      const r = await withPending("Removing unused images…", pruneImages(w.id))
      if (toastResult(r)) toast.success(r.value.freedBytes ? `Freed ${bytes(r.value.freedBytes)}` : "There were no unused images.")
    })
  const eraseDisk = () =>
    run(async () => {
      const volumes = volumesOf(db, w.id).map((v) => v.name)
      const ok = await confirm({
        title: force ? "Reset the disk and delete all volumes?" : "Reset the services disk?",
        description: force ? (
          <>
            <p>
              {volumes.length === 0
                ? "Everything on the disk is"
                : volumes.length === 1
                  ? `The volume ${volumes[0]} and everything in it are`
                  : `The ${volumes.length} volumes ${listAnd(volumes)} and everything in them are`}{" "}
              permanently deleted, and every service is turned off.
            </p>
            <p>Settings of the services are kept, but you have to add volumes again before turning them on. This cannot be undone.</p>
          </>
        ) : (
          "Deletes the downloaded images and gives the disk space back to the server. There are no volumes left on it. Images are downloaded again when a service starts."
        ),
        confirmText: force ? "Delete everything and reset" : "Reset disk",
        destructive: true,
        requireText: force ? w.name : undefined,
      })
      if (ok) toastResult(await withPending("Resetting the services disk…", resetServicesDisk(w.id, force)), "Services disk reset")
    })

  return (
    <section className="rounded-xl border bg-card px-4 py-3">
      <div className="flex flex-wrap items-center gap-3">
        <ServerIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        <div className="min-w-0 flex-1 basis-60">
          <h2 className="flex flex-wrap items-center gap-1.5 text-sm font-medium">
            Service sandbox
            <Pill tone={summary.tone} icon={busyStatus(box) ? <Spinner decorative className="size-3" /> : undefined}>
              {summary.label}
            </Pill>
          </h2>
          <p className="text-xs text-muted-foreground">{summary.detail}</p>
          <p role="status" className="sr-only">
            Service sandbox: {summary.label}.
          </p>
        </div>
        {can && servicesOn(db) && <ServiceSandboxButtons w={w} box={box} />}
      </div>
      <p className="mt-2 border-t pt-2 text-xs text-muted-foreground">
        All services in this workspace share one sandbox with {plural(cpus, "CPU core")} and {mb(memMb)} of memory. It's separate from sessions and web apps,
        and can't see /workspace, caches or uploads.
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2 border-t pt-2">
        <p className="min-w-0 flex-1 basis-60 text-xs text-muted-foreground">
          <span className="font-medium text-foreground">Services disk:</span> {bytes(w.servicesDiskBytes)} used by volumes and images. It counts toward the
          workspace's disk quota of {mb(w.quotaMb)}.
        </p>
        {admin && (
          <RowMenu label="Services disk actions">
            {pruneBlocked ? (
              <UnavailableMenuItem why={pruneBlocked}>
                <ContainerIcon /> Remove unused images
              </UnavailableMenuItem>
            ) : (
              <DropdownMenuItem onSelect={() => void prune()}>
                <ContainerIcon /> Remove unused images
              </DropdownMenuItem>
            )}
            {resetBlocked ? (
              <UnavailableMenuItem why={resetBlocked}>
                <Trash2Icon /> Reset services disk
              </UnavailableMenuItem>
            ) : (
              <DropdownMenuItem variant="destructive" onSelect={() => void eraseDisk()}>
                <Trash2Icon /> Reset services disk
              </DropdownMenuItem>
            )}
          </RowMenu>
        )}
      </div>
    </section>
  )
}

export function ServiceSandboxesList() {
  const db = useDb()
  const boxes = db.serviceSandboxes.filter((b) => db.workspaces.some((w) => w.id === b.workspaceId))
  if (boxes.length === 0) return <EmptyState icon={<ServerIcon />} title="No service sandboxes are running." />
  return (
    <ul className="divide-y rounded-xl border bg-card">
      {boxes.map((box) => {
        const w = db.workspaces.find((x) => x.id === box.workspaceId)!
        const summary = sandboxSummary(db, w, box, null)
        return (
          <li key={box.workspaceId} className="flex flex-wrap items-center gap-3 px-4 py-3">
            <ServerIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <div className="min-w-0 flex-1 basis-60">
              <p className="flex flex-wrap items-center gap-1.5 text-sm font-medium">
                <Link to={`/settings/workspace/${w.id}/services`} className="break-all hover:underline">
                  {w.name}
                </Link>
                <Pill tone={summary.tone}>{summary.label}</Pill>
              </p>
              <p className="text-xs text-muted-foreground">
                {ownerLabel(db, w)} · {box.services.join(", ") || "no services turned on"} · {bytes(w.servicesDiskBytes)} on disk · {summary.detail}
              </p>
            </div>
            {servicesOn(db) && <ServiceSandboxButtons w={w} box={box} named />}
          </li>
        )
      })}
    </ul>
  )
}
