import type { CheckConfig, ScheduleSpec, ServiceProcess, ServiceSpec, Settings, SiteProcess, WebSiteSpec } from "../../shared/model.ts"
import { parseArgs, serviceAddresses } from "../../shared/services.ts"
import { checkStatusText, scheduleErrorText, SERVICE_STATE_TEXT, serviceErrorText, webErrorText } from "../../shared/wording.ts"
import type { Ctx } from "../context.ts"
import { getLabeled, usable } from "../core/acl.ts"
import { json } from "../db/index.ts"
import type { ScheduleRow, ServiceRow, WebSiteRow, WorkspaceRow } from "../db/rows.ts"
import { serviceProcess, serviceVmOf } from "../services/sandbox.ts"
import { serviceSettingsOf, volumeViews } from "../services/services.ts"
import { siteUrl } from "../web/auth.ts"
import { webVmOf } from "../web/sandbox.ts"
import { getSite, siteSettings, siteView } from "../web/sites.ts"
import { scheduleView } from "./schedules.ts"
import { scrubberFor } from "./scrub.ts"

export const REVOKED = "[revoked]"

export function hideWorkspaceSecrets<T>(ctx: Ctx, w: WorkspaceRow, value: T): T {
  const configured = ctx.db.all<{ ids: string }>(
    `SELECT check_credential_ids AS ids FROM schedules WHERE workspace_id = ?
     UNION ALL SELECT credential_ids FROM schedules WHERE workspace_id = ?
     UNION ALL SELECT credential_ids FROM workspace_web_sites WHERE workspace_id = ?
     UNION ALL SELECT credential_ids FROM workspace_services WHERE workspace_id = ?
     UNION ALL SELECT json_array(registry_credential_id) FROM workspace_services WHERE workspace_id = ? AND registry_credential_id IS NOT NULL
     UNION ALL SELECT json_array(resource_id) FROM workspace_resources WHERE workspace_id = ? AND resource_kind = 'credential'`,
    ...Array(6).fill(w.id),
  )
  const scrubbers = [
    ctx.runtime.checkVms.get(w.id)?.scrubber,
    webVmOf(ctx, w.id)?.scrubber,
    serviceVmOf(ctx, w.id)?.scrubber,
    scrubberFor(
      ctx,
      configured.flatMap((row) => json<string[]>(row.ids)),
    ),
  ]
  return scrubbers.reduce((out, scrubber) => scrubber?.scrub(out) ?? out, value)
}

const FIELD_NAMES: Record<string, string> = { env: "env_vars", healthcheck: "healthcheck_cmd", mounts: "volumes" }
export const fieldName = (key: string) => FIELD_NAMES[key] ?? key.replace(/Id(s?)$/, "$1").replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)

type Kind = "credential" | "mcp_server" | "data_source"

const nameOf = (ctx: Ctx, w: WorkspaceRow, kind: Kind, id: string) => (usable(ctx, w, kind, id) && getLabeled(ctx, kind, id)?.name) || REVOKED
export const namesOf = (ctx: Ctx, w: WorkspaceRow, kind: Kind, ids: string[]) => ids.map((id) => nameOf(ctx, w, kind, id))
const orNull = (text: string) => text || null
const argsOrNull = (text: string) => (text ? parseArgs(text) : null)

export const siteFields = (ctx: Ctx, w: WorkspaceRow, s: Settings<WebSiteSpec>) => ({
  name: s.name,
  subdomain: s.subdomain,
  command: s.command,
  port: s.port,
  cwd: s.cwd,
  visibility: s.visibility,
  credentials: namesOf(ctx, w, "credential", s.credentialIds),
  enabled: s.enabled,
})

export function serviceFields(ctx: Ctx, w: WorkspaceRow, s: Settings<ServiceSpec>) {
  const volumes = volumeViews(ctx, [w.id])
  return {
    name: s.name,
    image: s.image,
    ports: s.ports,
    entrypoint: argsOrNull(s.entrypoint),
    command: argsOrNull(s.command),
    env_vars: Object.fromEntries(s.env.map(({ key, value }) => [key, value])),
    credentials: namesOf(ctx, w, "credential", s.credentialIds),
    registry_credential: s.registryCredentialId && nameOf(ctx, w, "credential", s.registryCredentialId),
    volumes: s.mounts.map((mount) => ({
      name: volumes.find((volume) => volume.id === mount.volumeId)?.name ?? mount.newName,
      mount_path: mount.mountPath,
      read_only: mount.readOnly,
    })),
    healthcheck_cmd: orNull(s.healthcheck),
    memory_mb: s.memoryMb,
    stop_grace_s: s.stopGraceS,
    enabled: s.enabled,
  }
}

const configFields = (config: CheckConfig) =>
  Object.fromEntries(Object.entries(config).flatMap(([key, value]) => (value === "" && key !== "query" ? [] : [[fieldName(key), value]])))

function checkFields(ctx: Ctx, w: WorkspaceRow, s: ScheduleSpec) {
  if (s.checkKind === "none") return {}
  return {
    ...(s.checkKind === "command"
      ? {
          check_command: orNull(s.checkCommand),
          check_cwd: s.checkCwd,
          check_credentials: namesOf(ctx, w, "credential", s.checkCredentialIds),
        }
      : { check_config: s.checkConfig && configFields(s.checkConfig) }),
    ...(s.checkKind === "web_site" ? { check_web_site: s.checkWebSiteId && (getSite(ctx, s.checkWebSiteId)?.name ?? REVOKED) } : {}),
    ...(s.checkKind === "data_source"
      ? { check_data_source: s.checkDataSourceId && nameOf(ctx, w, "data_source", s.checkDataSourceId) }
      : { check_timeout_s: s.checkTimeoutS }),
    trigger_after_failures: s.triggerAfterFailures,
    cooldown_min: s.cooldownMin,
    retrigger_policy: s.retriggerPolicy,
    max_triggers_per_day: s.maxTriggersPerDay,
  }
}

export const scheduleFields = (ctx: Ctx, w: WorkspaceRow, s: Settings<ScheduleSpec>) => ({
  name: s.name,
  mode: s.mode,
  prompt: orNull(s.prompt),
  credentials: namesOf(ctx, w, "credential", s.credentialIds),
  mcp_servers: namesOf(ctx, w, "mcp_server", s.mcpServerIds),
  check_kind: s.checkKind,
  ...checkFields(ctx, w, s),
  rrule: s.rrule,
  dtstart: s.dtstart,
  tzid: s.tzid,
  max_runtime_min: s.maxRuntimeMin,
  enabled: s.enabled,
})

const SITE_STATE_TEXT: Record<SiteProcess["state"], string> = {
  starting: "starting",
  running: "running",
  restarting: "stopped unexpectedly and will be restarted",
  crash_loop: "keeps crashing and was not restarted again",
}

type Runnable = { enabled: number; last_error: string | null }
type Sandbox = { status: string; error: string | null }

function runState(row: Runnable, sandbox: Sandbox | undefined, state: string | undefined, errorText: (error: string) => string) {
  if (!row.enabled) return { status: "turned off", ...(row.last_error ? { problem: errorText(row.last_error) } : {}) }
  const error = row.last_error ?? (state ? null : sandbox?.error)
  return { status: state ?? (sandbox?.status === "starting" ? "starting" : "stopped"), ...(error ? { problem: errorText(error) } : {}) }
}

export function siteItem(ctx: Ctx, w: WorkspaceRow, row: WebSiteRow, next?: "starting") {
  const { process } = siteView(ctx, row)
  return {
    id: row.id,
    ...siteFields(ctx, w, siteSettings(row)),
    url: siteUrl(ctx, row),
    ...runState(row, webVmOf(ctx, w.id), next ?? (process ? SITE_STATE_TEXT[process.state] : undefined), webErrorText),
  }
}

export function serviceItem(ctx: Ctx, w: WorkspaceRow, row: ServiceRow, next?: ServiceProcess["state"]) {
  const settings = serviceSettingsOf(ctx, row)
  const state = next ?? serviceProcess(ctx, row)?.state
  return {
    id: row.id,
    ...serviceFields(ctx, w, settings),
    resolved_digest: row.resolved_digest,
    addresses: serviceAddresses(settings),
    ...runState(row, serviceVmOf(ctx, w.id), state && SERVICE_STATE_TEXT[state], serviceErrorText),
  }
}

export function scheduleItem(ctx: Ctx, w: WorkspaceRow, row: ScheduleRow) {
  const view = scheduleView(row)
  return {
    id: row.id,
    ...scheduleFields(ctx, w, view),
    next_runs: view.upcoming.slice(0, 3),
    last_run_at: row.last_fire_at,
    active_session_id: row.active_session_id,
    ...(row.check_kind === "none"
      ? {}
      : {
          last_check: row.last_check_status
            ? `${checkStatusText(row.last_check_status, { mode: row.mode, kind: row.check_kind })} at ${row.last_check_at}`
            : "not checked yet",
          failed_checks_in_a_row: row.consecutive_failures,
          checks_that_could_not_run_in_a_row: row.consecutive_check_errors,
          last_acted_at: row.last_trigger_at,
          actions_today: view.triggersToday,
        }),
    ...(row.last_error ? { problem: scheduleErrorText(row.last_error) } : {}),
  }
}
