import { cn } from "cn"
import { CheckIcon, PlusIcon, Trash2Icon, TriangleAlertIcon } from "lucide-react"
import * as React from "react"
import { Link } from "react-router"

import {
  envProblem,
  filledEnv,
  MAX_STOP_GRACE_S,
  maxServiceMemory,
  MIN_SERVICE_MEMORY_MB,
  MIN_STOP_GRACE_S,
  mountProblems,
  SERVICE_FIELD_LABELS,
  serviceHost,
  type ServiceContext,
} from "@shared/services"
import { DialogForm, FieldBlock } from "@/components/editors"
import { Affixed } from "@/components/sandbox"
import { ResourceChecklist } from "@/components/sessions"
import { Callout, IconBtn, Pill } from "@/components/shared"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { Switch } from "@/components/ui/switch"
import { saveService } from "@/lib/actions"
import { listAnd, plural } from "@/lib/format"
import { envCredentials, unavailableAccess } from "@/lib/perms"
import {
  EMPTY_SERVICE,
  freeVolumeName,
  fromPreset,
  looksSecret,
  lostData,
  missingPassword,
  presetFor,
  problemsOf,
  registryCredentials,
  SERVICE_PRESETS,
  serviceContext,
  serviceSandboxOf,
  serviceSpecOf,
  serviceState,
  volumesOf,
  volumeUsers,
  type ServicePreset,
} from "@/lib/services"
import { confirm, useDb } from "@/lib/store"
import { toast } from "@/lib/toast"
import type { ContainerService, EnvVar, ID, ServiceMount, ServiceSpec, Workspace } from "@/lib/types"

function PortsInput({
  value,
  onChange,
  ...input
}: Omit<React.ComponentProps<"input">, "value" | "onChange"> & { value: number[]; onChange: (v: number[]) => void }) {
  const parse = (text: string) =>
    text
      .split(/[\s,]+/)
      .filter(Boolean)
      .map((part) => (/^\d+$/.test(part) ? Number(part) : NaN))
  const [text, setText] = React.useState(value.join(", "))
  const shown = parse(text).join() === value.join() ? text : value.join(", ")
  return (
    <Input
      {...input}
      value={shown}
      autoComplete="off"
      onChange={(e) => {
        setText(e.target.value)
        onChange(parse(e.target.value))
      }}
    />
  )
}

const NEW_VOLUME = "new"

function focusAddButton(e: React.MouseEvent<HTMLElement>) {
  const group = e.currentTarget.closest("[role=group]")
  setTimeout(() => group?.querySelector<HTMLElement>("[data-add-row]")?.focus())
}

function MountsEditor({
  w,
  value,
  onChange,
  context,
  serviceName,
  idPrefix,
  defaultPath,
  showMissing,
}: {
  w: Workspace
  value: ServiceMount[]
  onChange: (v: ServiceMount[]) => void
  context: ServiceContext
  serviceName: string
  idPrefix: string
  defaultPath?: string
  showMissing?: boolean
}) {
  const db = useDb()
  const volumes = volumesOf(db, w.id)
  const set = (i: number, patch: Partial<ServiceMount>) => onChange(value.map((m, j) => (j === i ? { ...m, ...patch } : m)))
  const taken = value.map((m) => m.newName)
  const covered = value.some((m) => `${m.mountPath.trim()}/`.startsWith(`${defaultPath}/`))
  const suggestion = defaultPath && !covered ? defaultPath : ""
  const add = () => onChange([...value, { volumeId: null, newName: freeVolumeName(db, w, serviceName, taken), mountPath: suggestion, readOnly: false }])
  return (
    <div role="group" aria-labelledby={`${idPrefix}-volumes-label`} className="space-y-2">
      <div>
        <p id={`${idPrefix}-volumes-label`} className="text-sm font-medium">
          Volumes
        </p>
        <p className="text-xs text-muted-foreground">
          Folders whose data is kept when the service restarts, its image is updated, or the service is deleted. One service at a time can write to a volume;
          others can read it.
        </p>
      </div>
      {value.length === 0 && (
        <Callout tone="amber" icon={<TriangleAlertIcon />} title="This service's data is temporary">
          Without a volume, everything it stores is lost each time it restarts or its image is updated. That's fine for caches and tools, but not for databases.
        </Callout>
      )}
      {value.map((m, i) => {
        const problems = mountProblems(value, i, context)
        const id = `${idPrefix}-mount-${i}`
        const label = `Volume ${i + 1}`
        const pathError = m.mountPath || showMissing ? problems.path : undefined
        return (
          <div key={i} className="space-y-2 rounded-lg border p-2.5">
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium">{label}</span>
              {m.volumeId ? <Pill>Existing</Pill> : <Pill tone="sky">New</Pill>}
              <IconBtn
                label={`Remove volume ${i + 1} from this service`}
                size="icon-sm"
                className="ml-auto"
                onClick={(e) => {
                  onChange(value.filter((_, j) => j !== i))
                  if (i === value.length - 1) focusAddButton(e)
                }}
              >
                <Trash2Icon />
              </IconBtn>
            </div>
            <div className="grid gap-2.5 sm:grid-cols-2">
              <label className="space-y-1 text-xs text-muted-foreground">
                <span className="sr-only">{label}: </span>Volume
                <NativeSelect
                  className="w-full text-foreground"
                  aria-describedby={m.volumeId && problems.volume ? `${id}-volume` : undefined}
                  aria-invalid={!!m.volumeId && !!problems.volume}
                  value={m.volumeId ?? NEW_VOLUME}
                  onChange={(e) =>
                    set(
                      i,
                      e.target.value === NEW_VOLUME
                        ? { volumeId: null, newName: freeVolumeName(db, w, serviceName, taken), readOnly: false }
                        : { volumeId: e.target.value, newName: "" },
                    )
                  }
                >
                  <NativeSelectOption value={NEW_VOLUME}>Create a new volume</NativeSelectOption>
                  {volumes.map((v) => {
                    const writer = volumeUsers(db, v.id).find((u) => u.service.id !== context.serviceId && !u.mount.readOnly)
                    return (
                      <NativeSelectOption key={v.id} value={v.id}>
                        {v.name}
                        {writer ? ` (${writer.service.name} writes to it)` : volumeUsers(db, v.id).length ? "" : " (not in use)"}
                      </NativeSelectOption>
                    )
                  })}
                  {m.volumeId && !volumes.some((v) => v.id === m.volumeId) && <NativeSelectOption value={m.volumeId}>No longer available</NativeSelectOption>}
                </NativeSelect>
              </label>
              {!m.volumeId && (
                <label className="space-y-1 text-xs text-muted-foreground">
                  <span className="sr-only">{label}: </span>Name of the new volume
                  <Input
                    aria-describedby={problems.volume ? `${id}-volume` : undefined}
                    aria-invalid={!!problems.volume}
                    value={m.newName}
                    onChange={(e) => set(i, { newName: e.target.value })}
                    placeholder="postgres-data"
                    className="font-mono text-[0.8125rem] text-foreground"
                    autoComplete="off"
                    spellCheck={false}
                  />
                </label>
              )}
              <label className={cn("space-y-1 text-xs text-muted-foreground", !m.volumeId && "sm:col-span-2")}>
                <span className="sr-only">{label}: </span>Folder inside the container
                <Input
                  aria-describedby={pathError ? `${id}-path` : undefined}
                  aria-invalid={!!pathError}
                  value={m.mountPath}
                  onChange={(e) => set(i, { mountPath: e.target.value })}
                  placeholder="/data"
                  className="font-mono text-[0.8125rem] text-foreground"
                  autoComplete="off"
                  spellCheck={false}
                />
              </label>
              {(m.volumeId || m.readOnly) && (
                <label className="flex w-fit items-center gap-2 text-[0.8125rem]">
                  <Checkbox checked={m.readOnly} onCheckedChange={(on) => set(i, { readOnly: on === true })} />
                  <span>
                    <span className="sr-only">{label}: </span>Read-only
                  </span>
                </label>
              )}
            </div>
            {problems.volume && (
              <p id={`${id}-volume`} role="alert" className="text-xs text-destructive">
                {problems.volume}
              </p>
            )}
            {pathError && (
              <p id={`${id}-path`} role="alert" className="text-xs text-destructive">
                {pathError}
              </p>
            )}
          </div>
        )
      })}
      <Button type="button" variant="outline" size="sm" data-add-row="" onClick={add}>
        <PlusIcon /> Add volume{suggestion && <span className="font-mono text-xs font-normal text-muted-foreground">at {suggestion}</span>}
      </Button>
    </div>
  )
}

function EnvEditor({
  value,
  onChange,
  idPrefix,
  problem,
}: {
  value: EnvVar[]
  onChange: (v: EnvVar[]) => void
  idPrefix: string
  problem: ReturnType<typeof envProblem>
}) {
  const set = (i: number, patch: Partial<EnvVar>) => onChange(value.map((e, j) => (j === i ? { ...e, ...patch } : e)))
  const secret = looksSecret(value)
  return (
    <div role="group" aria-labelledby={`${idPrefix}-env-label`} className="space-y-2">
      <div>
        <p id={`${idPrefix}-env-label`} className="text-sm font-medium">
          {SERVICE_FIELD_LABELS.env}
        </p>
        <p className="text-xs text-muted-foreground">
          Not for passwords: everyone in the workspace and the agent can read these values. Use a credential below for anything secret.
        </p>
      </div>
      {value.map((e, i) => (
        <div key={i} className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)_2rem] items-center gap-2">
          <Input
            aria-label={`Name of variable ${i + 1}`}
            aria-describedby={problem?.row === i ? `${idPrefix}-env-error` : undefined}
            aria-invalid={problem?.row === i}
            value={e.key}
            placeholder="POSTGRES_DB"
            onChange={(x) => set(i, { key: x.target.value.trim() })}
            className="font-mono text-[0.8125rem]"
            autoComplete="off"
            spellCheck={false}
          />
          <Input
            aria-label={`Value of ${e.key || `variable ${i + 1}`}`}
            value={e.value}
            placeholder="app"
            onChange={(x) => set(i, { value: x.target.value })}
            className="font-mono text-[0.8125rem]"
            autoComplete="off"
            spellCheck={false}
          />
          <IconBtn
            label={`Remove ${e.key || `variable ${i + 1}`}`}
            size="icon-sm"
            onClick={(x) => {
              onChange(value.filter((_, j) => j !== i))
              if (i === value.length - 1) focusAddButton(x)
            }}
          >
            <Trash2Icon />
          </IconBtn>
        </div>
      ))}
      {problem && (
        <p id={`${idPrefix}-env-error`} role="alert" className="text-xs text-destructive">
          {problem.text}
        </p>
      )}
      {secret.length > 0 && (
        <Callout tone="amber" icon={<TriangleAlertIcon />}>
          {listAnd(secret)} {secret.length === 1 ? "looks" : "look"} like a secret. Save it as a credential instead, so its value stays hidden.
        </Callout>
      )}
      <Button type="button" variant="outline" size="sm" data-add-row="" onClick={() => onChange([...value, { key: "", value: "" }])}>
        <PlusIcon /> Add variable
      </Button>
    </div>
  )
}

export function ServiceFields({
  w,
  value,
  onChange,
  serviceId,
  idPrefix,
  review,
  showMissing = review,
}: {
  w: Workspace
  value: ServiceSpec
  onChange: (v: ServiceSpec) => void
  serviceId?: ID
  idPrefix: string
  review?: boolean
  showMissing?: boolean
}) {
  const db = useDb()
  const set = (patch: Partial<ServiceSpec>) => onChange({ ...value, ...patch })
  const context = serviceContext(db, w, serviceId)
  const problems = problemsOf(db, w, value, serviceId)
  const mountError = value.mounts.some((_, i) => Object.keys(mountProblems(value.mounts, i, context)).length) ? undefined : problems.mounts
  const missing = unavailableAccess(db, w, [...value.credentialIds, ...(value.registryCredentialId ? [value.registryCredentialId] : [])], [])
  const registries = registryCredentials(db, w)
  const password = missingPassword(db, w, value)
  const provider = password?.credential
  const advanced = [value.entrypoint, value.command, value.healthcheck, value.memoryMb].some(Boolean)
  const [open, setOpen] = React.useState(review || (!!serviceId && advanced))
  const advancedProblem = problems.entrypoint || problems.command || problems.healthcheck || problems.memory || problems.grace
  const mono = { className: "font-mono text-[0.8125rem]", spellCheck: false, autoComplete: "off" } as const
  return (
    <>
      <FieldBlock
        label="Name"
        htmlFor={`${idPrefix}-name`}
        hint={
          serviceId
            ? "Also its address. If you change it, apps and scripts that connect to the old address stop working."
            : "Also its address: apps and sessions in this workspace connect to it by this name."
        }
        error={value.name.trim() || showMissing ? problems.name : null}
      >
        <Affixed
          id={`${idPrefix}-name`}
          after={serviceHost("")}
          value={value.name}
          onChange={(e) => set({ name: e.target.value.toLowerCase() })}
          placeholder="db"
          spellCheck={false}
          autoComplete="off"
        />
      </FieldBlock>
      <div className="grid gap-5 sm:grid-cols-[1fr_11rem]">
        <FieldBlock
          label="Container image"
          htmlFor={`${idPrefix}-image`}
          hint="From Docker Hub, unless it starts with another registry, such as ghcr.io/acme/db:1."
          error={value.image.trim() || showMissing ? problems.image : null}
        >
          <Input id={`${idPrefix}-image`} value={value.image} onChange={(e) => set({ image: e.target.value })} placeholder="postgres:17" {...mono} />
        </FieldBlock>
        <FieldBlock label="Ports" htmlFor={`${idPrefix}-ports`} hint="Separated by commas. Leave empty if nothing connects to it." error={problems.ports}>
          <PortsInput id={`${idPrefix}-ports`} value={value.ports} onChange={(ports) => set({ ports })} placeholder="5432" {...mono} />
        </FieldBlock>
      </div>
      <FieldBlock
        label="Registry sign-in (optional)"
        htmlFor={`${idPrefix}-registry`}
        hint={
          registries.length
            ? "Only for private images. Used to download the image; the service itself never sees it."
            : "Only for private images. To use one, turn on an API key credential with REGISTRY_USERNAME and REGISTRY_PASSWORD for this workspace."
        }
        error={problems.registry}
      >
        <NativeSelect
          id={`${idPrefix}-registry`}
          className="w-full"
          value={value.registryCredentialId ?? ""}
          disabled={!registries.length && !value.registryCredentialId}
          onChange={(e) => set({ registryCredentialId: e.target.value || null })}
        >
          <NativeSelectOption value="">None (public image)</NativeSelectOption>
          {registries.map((c) => (
            <NativeSelectOption key={c.id} value={c.id}>
              {c.name}
            </NativeSelectOption>
          ))}
          {value.registryCredentialId && !registries.some((c) => c.id === value.registryCredentialId) && (
            <NativeSelectOption value={value.registryCredentialId}>No longer available</NativeSelectOption>
          )}
        </NativeSelect>
      </FieldBlock>
      <MountsEditor
        w={w}
        value={value.mounts}
        onChange={(mounts) => set({ mounts })}
        context={context}
        serviceName={value.name}
        idPrefix={idPrefix}
        defaultPath={presetFor(value.image)?.mountPath}
        showMissing={showMissing}
      />
      {mountError && (
        <p role="alert" className="text-xs text-destructive">
          {mountError}
        </p>
      )}
      <EnvEditor value={value.env} onChange={(env) => set({ env })} idPrefix={idPrefix} problem={envProblem(value, context)} />
      <div className="space-y-1.5">
        <p id={`${idPrefix}-credentials-label`} className="text-sm font-medium">
          Credentials (optional)
        </p>
        <p className="text-xs text-muted-foreground">
          Their values become environment variables for this service only. Only API key credentials turned on for this workspace can be used.
        </p>
        {password && (
          <Callout tone="amber" icon={<TriangleAlertIcon />} title={`This image needs ${password.key} to start`}>
            {provider ? (
              <>
                The credential {provider.name} has it.
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="mt-2 flex"
                  onClick={() => set({ credentialIds: [...value.credentialIds, provider.id] })}
                >
                  Use {provider.name}
                </Button>
              </>
            ) : (
              <>
                Create an API key credential that sets it, turn it on for this workspace, then tick it here.{" "}
                <Link className="underline underline-offset-2" to={`/settings/workspace/${w.id}/resources`}>
                  Open Data & access
                </Link>
              </>
            )}
          </Callout>
        )}
        <ResourceChecklist
          credentials={envCredentials(db, w)}
          connectors={[]}
          credentialIds={value.credentialIds}
          mcpServerIds={[]}
          onChange={(credentialIds) => set({ credentialIds })}
          credentialsLabelledBy={`${idPrefix}-credentials-label`}
          empty="No API key credentials are turned on for this workspace."
        />
        {missing.length > 0 && (
          <Callout
            tone="rose"
            title={`${plural(missing.length, "credential")} no longer available`}
            action={
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  const gone = new Set(missing.map((m) => m.id))
                  set({
                    credentialIds: value.credentialIds.filter((id) => !gone.has(id)),
                    registryCredentialId: value.registryCredentialId && gone.has(value.registryCredentialId) ? null : value.registryCredentialId,
                  })
                }}
              >
                Remove
              </Button>
            }
          >
            {missing.map((m) => m.name).join(", ")} can't be used in this workspace any more.
          </Callout>
        )}
      </div>
      <details className="group rounded-lg border" open={open || !!advancedProblem} onToggle={(e) => setOpen(e.currentTarget.open)}>
        <summary className="cursor-pointer rounded-lg px-3 py-2.5 text-sm font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring">
          Advanced
          <span className="block text-xs font-normal text-muted-foreground">Start command, health check, memory limit and shutdown time</span>
        </summary>
        <div className="space-y-5 border-t px-3 py-3">
          <FieldBlock
            label="Command"
            htmlFor={`${idPrefix}-command`}
            hint="Replaces the image's own command. Shell features such as && and $VARIABLES don't work here. Leave empty for the default."
            error={problems.command}
          >
            <Input
              id={`${idPrefix}-command`}
              value={value.command}
              onChange={(e) => set({ command: e.target.value })}
              placeholder="redis-server --appendonly yes"
              {...mono}
            />
          </FieldBlock>
          <FieldBlock
            label="Entrypoint"
            htmlFor={`${idPrefix}-entrypoint`}
            hint="The program the command is passed to. Leave empty for the image's default."
            error={problems.entrypoint}
          >
            <Input
              id={`${idPrefix}-entrypoint`}
              value={value.entrypoint}
              onChange={(e) => set({ entrypoint: e.target.value })}
              placeholder="/docker-entrypoint.sh"
              {...mono}
            />
          </FieldBlock>
          <FieldBlock
            label="Health check"
            htmlFor={`${idPrefix}-health`}
            hint="Runs inside the container; the service counts as ready once it succeeds. Leave empty to only wait for its ports."
            error={problems.healthcheck}
          >
            <Input
              id={`${idPrefix}-health`}
              value={value.healthcheck}
              onChange={(e) => set({ healthcheck: e.target.value })}
              placeholder="pg_isready -U postgres"
              {...mono}
            />
          </FieldBlock>
          <div className="grid gap-5 sm:grid-cols-2">
            <FieldBlock
              label="Memory limit (MB)"
              htmlFor={`${idPrefix}-memory`}
              hint="Leave empty to share the sandbox's memory with the other services."
              error={problems.memory}
            >
              <Input
                id={`${idPrefix}-memory`}
                type="number"
                min={MIN_SERVICE_MEMORY_MB}
                max={maxServiceMemory(db.serviceSettings.memMb)}
                value={value.memoryMb ?? ""}
                onChange={(e) => set({ memoryMb: e.target.value === "" ? null : Number(e.target.value) })}
                placeholder="No limit"
              />
            </FieldBlock>
            <FieldBlock
              label="Time to shut down (seconds)"
              htmlFor={`${idPrefix}-grace`}
              hint="How long it gets to save its data before it's forced to stop."
              error={problems.grace}
            >
              <Input
                id={`${idPrefix}-grace`}
                type="number"
                min={MIN_STOP_GRACE_S}
                max={MAX_STOP_GRACE_S}
                value={Number.isFinite(value.stopGraceS) ? String(value.stopGraceS) : ""}
                onChange={(e) => set({ stopGraceS: e.target.value === "" ? NaN : Number(e.target.value) })}
              />
            </FieldBlock>
          </div>
        </div>
      </details>
    </>
  )
}

export const confirmTurnOff = (s: ContainerService) =>
  confirm({
    title: `Turn off ${s.name}?`,
    description: `The service stops and apps that use it can't connect until it's turned on again. Its settings and ${s.mounts.length ? "the data in its volumes" : "logs"} are kept.${lostData([s])}`,
    confirmText: "Turn off",
  })

export function ServiceForm({ w, service, onDone }: { w: Workspace; service: ContainerService | null; onDone: () => void }) {
  const db = useDb()
  const id = React.useId()
  const [spec, setSpec] = React.useState<ServiceSpec>(() => (service ? serviceSpecOf(service) : EMPTY_SERVICE))
  const [enabled, setEnabled] = React.useState(service?.enabled ?? true)
  const [template, setTemplate] = React.useState<string | null>(null)
  const [untouched, setUntouched] = React.useState(spec)
  const [showMissing, setShowMissing] = React.useState(false)
  const running = !!service && serviceState(db, service) !== "off" && serviceSandboxOf(db, w.id)?.status === "running"
  const newImage = !!service && spec.image.trim() !== service.image
  const pickTemplate = async (p: ServicePreset) => {
    const typed = (s: ServiceSpec) => JSON.stringify({ ...s, name: "", env: filledEnv(s.env) })
    const keepName = spec.name.trim() && spec.name !== untouched.name ? spec.name.trim() : undefined
    if (
      typed(spec) !== typed(untouched) &&
      !(await confirm({
        title: `Replace what you entered with the ${p.label} template?`,
        description: `The image, ports, volumes, variables, credentials and advanced settings are replaced.${keepName ? " The name stays." : ""}`,
        confirmText: "Use template",
      }))
    )
      return
    const next = fromPreset(db, w, p, keepName)
    setTemplate(p.id)
    setSpec(next)
    setUntouched(keepName ? { ...next, name: "" } : next)
    setShowMissing(false)
  }
  const save = async () => {
    const name = spec.name.trim()
    if (Object.keys(problemsOf(db, w, spec, service?.id)).length) {
      setShowMissing(true)
      await new Promise((resolve) => setTimeout(resolve))
      const first = document.getElementById(`${id}-name`)?.closest("form")?.querySelector<HTMLElement>("[aria-invalid=true]")
      first?.focus()
      if (first) return null
    }
    if (
      service &&
      name !== service.name &&
      !(await confirm({
        title: "Change the address?",
        description: `${serviceHost(service.name)} stops working. Anything that connects to it needs the new address, ${serviceHost(name)}.`,
        confirmText: "Change address",
      }))
    )
      return null
    if (service?.enabled && !enabled && !(await confirmTurnOff(service))) return null
    return saveService(w.id, service?.id ?? null, { ...spec, env: filledEnv(spec.env), enabled })
  }
  return (
    <DialogForm
      title={service ? `Edit ${service.name}` : "New service"}
      description="Run a database, cache or any other container that sessions and web apps in this workspace can connect to."
      submitLabel={service ? "Save" : "Add service"}
      errorTitle={service ? "Could not save the service" : "Could not add the service"}
      noValidate
      save={save}
      onSaved={() => {
        toast.success(service ? "Saved" : enabled ? "Service added. Downloading its image…" : "Service added")
        onDone()
      }}
      onCancel={onDone}
    >
      {!service && (
        <div role="group" aria-labelledby={`${id}-templates`} className="space-y-1.5">
          <p id={`${id}-templates`} className="text-sm font-medium">
            Start from a template
          </p>
          <div className="flex flex-wrap gap-1.5">
            {SERVICE_PRESETS.map((p) => (
              <Button
                key={p.id}
                type="button"
                size="sm"
                variant={template === p.id ? "secondary" : "outline"}
                aria-pressed={template === p.id}
                onClick={() => void pickTemplate(p)}
              >
                {template === p.id && <CheckIcon />} {p.label}
              </Button>
            ))}
          </div>
          <p className="text-xs text-muted-foreground">Fills in the image, port and a volume for its data. You can change everything below.</p>
        </div>
      )}
      <ServiceFields key={template} w={w} value={spec} onChange={setSpec} serviceId={service?.id} idPrefix={id} showMissing={showMissing} />
      <div className="flex items-start justify-between gap-4 rounded-lg border px-3 py-2.5">
        <div className="text-sm">
          <label htmlFor={`${id}-on`} className="font-medium">
            {service ? "Turned on" : "Start it now"}
          </label>
          <p id={`${id}-on-hint`} className="text-xs text-muted-foreground">
            {running && enabled
              ? `${
                  newImage
                    ? "Saving downloads the new image first. The current version keeps running until the download has finished."
                    : "Saving restarts the service if you changed how it runs."
                }${service.mounts.length ? " Its volumes are kept." : " It has no volume, so its data is lost when it restarts."}`
              : "When off, the service is saved but doesn't run."}
          </p>
        </div>
        <Switch id={`${id}-on`} checked={enabled} onCheckedChange={setEnabled} aria-describedby={`${id}-on-hint`} />
      </div>
    </DialogForm>
  )
}
