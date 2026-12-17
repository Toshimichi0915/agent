import { DEFAULT_STOP_GRACE_S, maxServiceMemory, registryKeysProblem, serviceProblems, type ServiceContext, type ServiceProblems } from "@shared/services"
import { serviceErrorText } from "@shared/wording"
import { listAnd, plural } from "./format"
import { envCredentials } from "./perms"
import type { ContainerService, Credential, EnvVar, ID, ServiceMount, ServiceSandbox, ServiceSpec, Snapshot, Workspace } from "./types"

export type ServiceState = "off" | "feature_off" | "stopped" | "starting" | "updating" | "running" | "crash_loop" | "pull_failed"

export const SERVICE_STATE_LABEL: Record<ServiceState, string> = {
  off: "Off",
  feature_off: "Services off",
  stopped: "Stopped",
  starting: "Starting",
  updating: "Updating",
  running: "Running",
  crash_loop: "Keeps crashing",
  pull_failed: "Download failed",
}

export const servicesOn = (db: Snapshot) => db.serviceSettings.enabled
export const servicesOf = (db: Snapshot, workspaceId: ID) => db.services.filter((s) => s.workspaceId === workspaceId)
export const volumesOf = (db: Snapshot, workspaceId: ID) => db.serviceVolumes.filter((v) => v.workspaceId === workspaceId)
export const serviceSandboxOf = (db: Snapshot, workspaceId: ID): ServiceSandbox | undefined => db.serviceSandboxes.find((b) => b.workspaceId === workspaceId)
export const enabledServices = (db: Snapshot, workspaceId: ID) => servicesOf(db, workspaceId).filter((s) => s.enabled)
export const showServices = (db: Snapshot, w: Workspace) => servicesOn(db) || servicesOf(db, w.id).length > 0 || volumesOf(db, w.id).length > 0

export function serviceState(db: Snapshot, service: ContainerService): ServiceState {
  if (!service.enabled) return "off"
  if (!servicesOn(db)) return "feature_off"
  const box = serviceSandboxOf(db, service.workspaceId)
  if (box?.status === "starting") return "starting"
  if (box?.status !== "running") return "stopped"
  return service.process?.state ?? (service.lastError === "image_pull_failed" ? "pull_failed" : "starting")
}

export const firstDownload = (db: Snapshot, service: ContainerService) => serviceState(db, service) === "starting" && !service.resolvedDigest
export const canUpdateService = (state: ServiceState) => state === "running" || state === "crash_loop" || state === "pull_failed"
export const hasCrashed = (service: ContainerService) => service.process !== null && service.process.exitCode !== null

export const shortDigest = (digest: string) => digest.replace(/^sha256:/, "").slice(0, 12)

export function lostData(services: ContainerService[]): string {
  const names = services.filter((s) => !s.mounts.length).map((s) => s.name)
  if (!names.length) return ""
  return names.length === 1 ? ` ${names[0]} has no volume and loses its data.` : ` ${listAnd(names)} have no volume and lose their data.`
}

export const volumeUsers = (db: Snapshot, volumeId: ID): { service: ContainerService; mount: ServiceMount }[] =>
  db.services.flatMap((service) => service.mounts.filter((m) => m.volumeId === volumeId).map((mount) => ({ service, mount })))

export const volumeName = (db: Snapshot, mount: ServiceMount) =>
  mount.volumeId ? (db.serviceVolumes.find((v) => v.id === mount.volumeId)?.name ?? "a deleted volume") : mount.newName.trim()

export const credentialServices = (db: Snapshot, workspaceId: ID, credentialId: ID) =>
  enabledServices(db, workspaceId).filter((s) => s.credentialIds.includes(credentialId) || s.registryCredentialId === credentialId)

export function newServiceProblem(db: Snapshot, w: Workspace): string | null {
  if (!servicesOn(db)) return serviceErrorText("services_off")
  const max = db.serviceSettings.maxServicesPerWorkspace
  return servicesOf(db, w.id).length >= max ? `A workspace can have at most ${plural(max, "service")}. Delete one first.` : null
}

export function resetProblem(db: Snapshot, w: Workspace): string | null {
  const box = serviceSandboxOf(db, w.id)
  if (box?.status === "maintenance") return "Wait until the cleanup has finished."
  if (box && box.status !== "stopped") return "Stop the service sandbox first."
  if (!w.servicesDiskBytes) return "There is nothing on the services disk."
  if (box?.error === "service_disk_fsck_failed" || !servicesOn(db) || !holdsData(db, w)) return null
  return "Turn off every service and delete every volume first."
}

export const holdsData = (db: Snapshot, w: Workspace) => volumesOf(db, w.id).length > 0 || enabledServices(db, w.id).length > 0

export function pruneProblem(db: Snapshot, w: Workspace): string | null {
  const box = serviceSandboxOf(db, w.id)
  if (!w.servicesDiskBytes) return "There are no images to remove."
  if (box?.status === "starting" || box?.status === "maintenance") return "Wait until the service sandbox is ready."
  if (box?.status === "running")
    return enabledServices(db, w.id).some((s) => s.process?.state === "updating" || firstDownload(db, s))
      ? "Wait until the current image download has finished."
      : null
  if (box?.error === "service_disk_fsck_failed") return "The services disk is damaged. Reset it instead."
  if (!servicesOn(db)) return "Container services are turned off on this server. Reset the services disk instead."
  return null
}

export const registryCredentials = (db: Snapshot, w: Workspace) => envCredentials(db, w).filter((c) => !registryKeysProblem(c.env.map((e) => e.key)))

export function serviceContext(db: Snapshot, w: Workspace, serviceId?: ID): ServiceContext {
  const { allowedRegistries, maxVolumesPerWorkspace, memMb } = db.serviceSettings
  return {
    serviceId,
    rules: {
      allowedRegistries,
      baseDomain: db.webHosting.baseDomain,
      maxVolumes: maxVolumesPerWorkspace,
      maxMemoryMb: maxServiceMemory(memMb),
    },
    services: servicesOf(db, w.id),
    volumes: volumesOf(db, w.id),
    credentials: envCredentials(db, w).map((c) => ({ id: c.id, name: c.name, keys: c.env.map((e) => e.key) })),
  }
}

export const problemsOf = (db: Snapshot, w: Workspace, spec: ServiceSpec, serviceId?: ID): ServiceProblems =>
  serviceProblems(spec, serviceContext(db, w, serviceId))

export const EMPTY_SERVICE: ServiceSpec = {
  name: "",
  image: "",
  entrypoint: "",
  command: "",
  ports: [],
  env: [],
  credentialIds: [],
  registryCredentialId: null,
  healthcheck: "",
  memoryMb: null,
  stopGraceS: DEFAULT_STOP_GRACE_S,
  mounts: [],
}

export type ServicePreset = {
  id: string
  label: string
  match: RegExp
  mountPath: string
  spec: Pick<ServiceSpec, "name" | "image" | "ports" | "command" | "healthcheck">
  password?: { key: string; accepts: RegExp }
}

export const SERVICE_PRESETS: ServicePreset[] = [
  {
    id: "postgres",
    label: "PostgreSQL",
    match: /(^|\/)(postgres|pgvector|postgis)(?=[:@]|$)/,
    mountPath: "/var/lib/postgresql",
    spec: { name: "postgres", image: "postgres:17", ports: [5432], command: "", healthcheck: "pg_isready -U postgres" },
    password: { key: "POSTGRES_PASSWORD", accepts: /^POSTGRES_(PASSWORD(_FILE)?|HOST_AUTH_METHOD)$/ },
  },
  {
    id: "redis",
    label: "Redis",
    match: /(^|\/)(redis|valkey)(?=[:@]|$)/,
    mountPath: "/data",
    spec: { name: "redis", image: "redis:8", ports: [6379], command: "redis-server --appendonly yes", healthcheck: "redis-cli ping" },
  },
  {
    id: "mysql",
    label: "MySQL",
    match: /(^|\/)(mysql|mariadb)(?=[:@]|$)/,
    mountPath: "/var/lib/mysql",
    spec: { name: "mysql", image: "mysql:8.4", ports: [3306], command: "", healthcheck: "mysqladmin ping -h 127.0.0.1" },
    password: {
      key: "MYSQL_ROOT_PASSWORD",
      accepts: /^(MYSQL|MARIADB)_(ROOT_PASSWORD(_FILE|_HASH)?|ALLOW_EMPTY(_ROOT)?_PASSWORD|RANDOM_ROOT_PASSWORD)$/,
    },
  },
  {
    id: "mongodb",
    label: "MongoDB",
    match: /(^|\/)mongo(?=[:@]|$)/,
    mountPath: "/data/db",
    spec: { name: "mongodb", image: "mongo:8", ports: [27017], command: "", healthcheck: "mongosh --quiet --eval 'db.runCommand({ ping: 1 })'" },
  },
  {
    id: "minio",
    label: "MinIO",
    match: /(^|\/)minio(?=[:@]|$)/,
    mountPath: "/data",
    spec: { name: "minio", image: "minio/minio:latest", ports: [9000, 9001], command: "server /data --console-address :9001", healthcheck: "" },
  },
]

export const presetFor = (image: string) => SERVICE_PRESETS.find((p) => p.match.test(image.trim()))

function freeName(base: string, used: Set<string>): string {
  for (let i = 1; ; i++) {
    const name = i === 1 ? base : `${base}-${i}`
    if (!used.has(name)) return name
  }
}

export const freeVolumeName = (db: Snapshot, w: Workspace, service: string, taken: string[] = []) =>
  freeName(`${(service.trim() || "service").slice(0, 50)}-data`, new Set([...volumesOf(db, w.id).map((v) => v.name), ...taken]))

export function fromPreset(db: Snapshot, w: Workspace, preset: ServicePreset, chosenName?: string): ServiceSpec {
  const name = chosenName ?? freeName(preset.spec.name, new Set(servicesOf(db, w.id).map((s) => s.name)))
  return {
    ...EMPTY_SERVICE,
    ...preset.spec,
    name,
    mounts: [{ volumeId: null, newName: freeVolumeName(db, w, name), mountPath: preset.mountPath, readOnly: false }],
  }
}

export function missingPassword(db: Snapshot, w: Workspace, spec: ServiceSpec): { key: string; credential?: Credential } | null {
  const password = presetFor(spec.image)?.password
  if (!password) return null
  const sets = (env: { key: string }[]) => env.some((e) => password.accepts.test(e.key))
  if (sets(spec.env.filter((e) => e.value)) || db.credentials.some((c) => spec.credentialIds.includes(c.id) && sets(c.env))) return null
  return { key: password.key, credential: envCredentials(db, w).find((c) => sets(c.env)) }
}

const SECRET_KEY_RE = /(PASS(WORD|WD)?|SECRET|TOKEN|API_?KEY|PRIVATE_KEY|CREDENTIALS?)$/i
export const looksSecret = (env: EnvVar[]) => env.filter((e) => e.value && SECRET_KEY_RE.test(e.key)).map((e) => e.key)

export const serviceSpecOf = ({
  name,
  image,
  entrypoint,
  command,
  ports,
  env,
  credentialIds,
  registryCredentialId,
  healthcheck,
  memoryMb,
  stopGraceS,
  mounts,
}: ServiceSpec): ServiceSpec => ({
  name,
  image,
  entrypoint,
  command,
  ports,
  env,
  credentialIds,
  registryCredentialId,
  healthcheck,
  memoryMb,
  stopGraceS,
  mounts,
})
