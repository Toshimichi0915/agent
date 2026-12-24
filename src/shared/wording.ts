import { LLM_ROLE_LABELS, type LlmRole } from "./llm.ts"
import type {
  Approval,
  ApprovalKind,
  CheckKind,
  CheckStatus,
  DomainError,
  EventType,
  LeftSetting,
  RelayPlan,
  RelaySettings,
  RequestOutcome,
  ScheduleMode,
  ServiceProcess,
  SiteRejection,
  SubagentStatus,
} from "./model.ts"
import { workspacePath } from "./skills.ts"

export const EVENT_LABELS: Record<EventType | "test", string> = {
  turn_completed: "Turn completed",
  plan_approval_needed: "Plan approval needed",
  credential_approval_needed: "Credential approval needed",
  mcp_approval_needed: "Connector approval needed",
  rollback_approval_needed: "Rollback approval needed",
  schedule_approval_needed: "Schedule approval needed",
  web_site_approval_needed: "Web app approval needed",
  service_approval_needed: "Service approval needed",
  classifier_halted: "Safety check paused the session",
  workspace_config_invalid: "Workspace needs attention",
  resource_revoked: "Access removed",
  credential_revoked: "Credential access revoked",
  session_completed: "Scheduled run completed",
  session_failed: "Session failed",
  budget_or_timeout_reached: "Budget or time limit reached",
  quota_exceeded: "Disk quota exceeded",
  web_site_crashed: "Web app keeps crashing",
  web_vm_stopped: "Web apps stopped",
  service_crashed: "Service keeps crashing",
  service_vm_stopped: "Services stopped",
  service_update_failed: "Service image update failed",
  schedule_check_failed: "Schedule check needs attention",
  schedule_check_error: "Schedule check keeps failing to run",
  relay_problem: "Relay problem",
  web_site_relay_problem: "Web app refused by the Relay",
  web_site_purge_failed: "Relay may still show old pages of a web app",
  web_address_problem: "Web app's address needs attention",
  test: "Test notification",
}

type Form = "done" | "now" | "next" | "tried"

const TOOLS: Record<string, [done: string, now: string, base: string, arg?: string]> = {
  Read: ["Read", "Reading", "read", "path"],
  LS: ["Listed", "Listing", "list", "path"],
  Glob: ["Looked for files", "Looking for files", "look for files", "pattern"],
  Grep: ["Searched for", "Searching for", "search for", "pattern"],
  Bash: ["Ran", "Running", "run", "command"],
  Write: ["Wrote", "Writing", "write", "path"],
  Edit: ["Edited", "Editing", "edit", "path"],
  data_source_list: ["Listed data sources", "Listing data sources", "list data sources"],
  data_source_search: ["Searched data sources for", "Searching data sources for", "search data sources for", "q"],
  data_source_read: ["Read document", "Reading document", "read document", "doc_id"],
  data_source_read_attachment: ["Read attachment", "Reading attachment", "read attachment", "attachment_id"],
  web_search: ["Searched the web for", "Searching the web for", "search the web for", "query"],
  web_fetch: ["Fetched", "Fetching", "fetch", "url"],
  browser_navigate: ["Opened", "Opening", "open", "url"],
  browser_click: ["Clicked", "Clicking", "click", "selector"],
  browser_type: ["Typed into", "Typing into", "type into", "selector"],
  browser_eval: ["Ran a script on the page", "Running a script on the page", "run a script on the page"],
  browser_snapshot: ["Read the page", "Reading the page", "read the page"],
  browser_screenshot: ["Took a screenshot", "Taking a screenshot", "take a screenshot"],
  submit_plan: ["Submitted a plan", "Submitting a plan", "submit a plan"],
  request_schedule: ["Asked for a schedule", "Asking for a schedule", "ask for a schedule", "name"],
  request_schedule_update: ["Asked to change schedule", "Asking to change schedule", "ask to change schedule", "schedule"],
  schedule_list: ["Listed schedules", "Listing schedules", "list schedules"],
  schedule_logs: ["Read the check log of schedule", "Reading the check log of schedule", "read the check log of schedule", "schedule"],
  request_credential: ["Asked for a credential", "Asking for a credential", "ask for a credential", "name"],
  request_mcp_server: ["Asked for a connector", "Asking for a connector", "ask for a connector", "name"],
  request_plan_rollback: ["Asked to go back to Plan mode", "Asking to go back to Plan mode", "ask to go back to Plan mode"],
  request_web_site: ["Asked to host a web app", "Asking to host a web app", "ask to host a web app", "name"],
  request_web_site_update: ["Asked to change web app", "Asking to change web app", "ask to change web app", "site"],
  web_list: ["Listed web apps", "Listing web apps", "list web apps"],
  web_logs: ["Read the logs of web app", "Reading the logs of web app", "read the logs of web app", "site"],
  web_restart: ["Restarted web app", "Restarting web app", "restart web app", "site"],
  request_service: ["Asked to add a service", "Asking to add a service", "ask to add a service", "name"],
  request_service_update: ["Asked to change service", "Asking to change service", "ask to change service", "service"],
  service_list: ["Listed services", "Listing services", "list services"],
  service_logs: ["Read the logs of service", "Reading the logs of service", "read the logs of service", "service"],
  service_restart: ["Restarted service", "Restarting service", "restart service", "service"],
  personal_skill_read: ["Loaded personal skill", "Loading personal skill", "load personal skill", "name"],
  subagent: ["Started subagents", "Starting subagents", "start subagents"],
  subagent_cancel: ["Stopped subagents", "Stopping subagents", "stop subagents"],
}

function verb(form: Form, [done, now, base]: [string, string, string, string?]): string {
  return form === "done" ? done : form === "now" ? now : form === "next" ? `Will ${base}` : `Tried to ${base}`
}

function withLine(target: string, fromLine: unknown): string {
  return target && typeof fromLine === "number" && Number.isInteger(fromLine) && fromLine > 1 ? `from line ${fromLine}: ${target}` : target
}

export function toolSummary(name: string, args: unknown, form: Form = "done"): { verb: string; target: string } {
  const connector = /^mcp__(.+?)__(.+)$/.exec(name)
  if (connector) return { verb: `${verb(form, ["Used", "Using", "use"])} ${connector[1]}:`, target: connector[2]! }
  const input = (args && typeof args === "object" ? args : null) as Record<string, unknown> | null
  if (name === "web_fetch") {
    const url = typeof input?.url === "string" ? input.url : ""
    if (typeof input?.prompt === "string" && input.prompt.trim()) {
      return { verb: verb(form, ["Summarized", "Summarizing", "summarize"]), target: url }
    }
    if (typeof input?.pattern === "string" && input.pattern.trim()) {
      return { verb: verb(form, ["Searched for", "Searching for", "search for"]), target: url ? `"${input.pattern}" in ${url}` : `"${input.pattern}"` }
    }
    return { verb: verb(form, TOOLS.web_fetch!), target: withLine(url, input?.start_line) }
  }
  const tool = TOOLS[name]
  const value = tool?.[3] ? input?.[tool[3]] : ""
  const target = typeof value === "string" && value ? value : name === "LS" ? "/workspace" : ""
  const fromLine = name === "Read" ? input?.offset : name === "data_source_read" || name === "data_source_read_attachment" ? input?.start_line : undefined
  return { verb: tool ? verb(form, tool) : name, target: withLine(target, fromLine) }
}

const ERROR_TEXT: Record<string, string> = {
  max_runtime: "it ran longer than its time limit",
  budget_usd: "it used up its budget",
  max_turns: "it reached its turn limit",
  global_daily_usd: "today's spending limit for this server was reached",
  workspace_daily_usd: "today's spending limit for this workspace was reached",
  paused: "hortus was paused by a System Admin",
  classifier_halted: "the safety check blocked several of its actions in a row",
  daemon_restarted: "hortus restarted while it was running",
  quota_exceeded: "the workspace is over its disk quota",
  host_disk_low: "the server is low on disk space",
  credential_revoked: "a credential it used was removed or is no longer allowed",
  resource_revoked: "a connector or data source it used was removed or is no longer allowed",
  user_disabled: "the account of the person driving it was disabled",
  access_revoked: "the person driving it lost access to this workspace",
  schedule_unauthorized: "the workspace no longer has an active admin",
  schedule_deleted: "its schedule was deleted",
  schedule_updated: "its schedule was changed to notify only",
  config_invalid: "the workspace needed attention from an admin before it could start",
  workspace_deleted: "its workspace was being deleted",
  secret_sync_failed: "its credentials could not be delivered to the sandbox",
  llm_error: "the model request failed",
  vm_boot_failed: "its sandbox could not start",
  internal_error: "something went wrong inside hortus",
}

export const errorText = (error: string) => ERROR_TEXT[error] ?? error.replaceAll("_", " ")

export const truncate = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text)

export function actionText(name: string, args: unknown): string {
  const command = (args as { command?: unknown } | null | undefined)?.command
  return name === "Bash" && typeof command === "string" && command ? command : JSON.stringify(args ?? {}, null, 2)
}

export function triedText(name: string, args: unknown): string {
  const { verb, target } = toolSummary(name, args, "tried")
  return target ? `${verb} ${target}` : verb
}

const REQUEST_TITLE: Record<ApprovalKind, string> = {
  plan_to_execution: "Review plan",
  add_credential: "Credential request",
  add_mcp_server: "Connector request",
  rollback_to_plan: "Request to return to Plan mode",
  schedule_register: "Schedule request",
  schedule_update: "Request to change a schedule",
  web_site_register: "Request to host a web app",
  web_site_update: "Request to change a web app",
  service_register: "Request to add a service",
  service_update: "Request to change a service",
  classifier_override: "Paused by a safety check",
}

export const ADMIN_APPROVES: Partial<Record<ApprovalKind, string>> = {
  schedule_register: "a schedule",
  schedule_update: "a change to a schedule",
  web_site_register: "a web app",
  web_site_update: "a change to a web app",
  service_register: "a service",
  service_update: "a change to a service",
}

export function approvalTitle(a: Pick<Approval, "kind" | "status">): string {
  return a.kind === "plan_to_execution" && a.status !== "pending" ? "Plan" : REQUEST_TITLE[a.kind]
}

export const REQUEST_OUTCOME_LABELS: Record<RequestOutcome, string> = {
  approved: "Approved",
  changes_requested: "Changes requested",
  rejected: "Rejected",
  cancelled: "Cancelled",
}

export function requestOutcome(a: Pick<Approval, "kind" | "status">): RequestOutcome {
  if (a.status === "approved") return "approved"
  if (a.status === "rejected") return a.kind === "plan_to_execution" ? "changes_requested" : "rejected"
  return "cancelled"
}

export function requestOutcomeText(a: Pick<Approval, "kind" | "status" | "record">): string {
  const outcome = requestOutcome(a)
  if (a.kind === "classifier_override" && outcome !== "cancelled") return outcome === "approved" ? "Allowed once" : "Kept blocked"
  if (outcome !== "approved" || !a.record) return REQUEST_OUTCOME_LABELS[outcome]
  const { siteOff, edits } = a.record
  const label = siteOff ? "Approved as turned off" : "Approved"
  return Object.keys(edits).length ? `${label}${siteOff ? "," : ""} with changes` : label
}

export function requestSummary({ kind, payload: p, record }: Pick<Approval, "kind" | "payload" | "record">): string {
  const plainLine = (text: string) =>
    (text.split("\n").find((line) => line.trim() && !/^\s*#/.test(line)) ?? "")
      .replace(/^[\s>-]+/, "")
      .replace(/[*`]+/g, "")
      .trim()
  const name = record?.items.find((item) => item.id === (p.credentialId ?? p.mcpServerId))?.name
  const site = record?.site ?? p.site
  const service = record?.service ?? p.service
  const text: Record<ApprovalKind, () => string | undefined> = {
    plan_to_execution: () => plainLine(record?.edits.planMd ?? p.planMd ?? ""),
    add_credential: () => [name, p.reason].filter(Boolean).join(": "),
    add_mcp_server: () => [name, p.reason].filter(Boolean).join(": "),
    rollback_to_plan: () => p.reason,
    schedule_register: () => p.schedule?.name,
    schedule_update: () => (record?.schedule ?? p.schedule?.target?.before ?? p.schedule)?.name,
    web_site_register: () => site?.name,
    web_site_update: () => (record?.site ?? p.site?.target?.before ?? p.site)?.name,
    service_register: () => service && `${service.name} (${service.image})`,
    service_update: () => (record?.service ?? p.service?.target?.before ?? p.service)?.name,
    classifier_override: () => triedText(p.toolName ?? "", p.args),
  }
  return truncate(text[kind]() ?? "", 160)
}

const REQUEST_CANCELLED_TEXT: Record<string, string> = {
  user_disabled: "The account of the person the agent was working for was disabled.",
  access_revoked: "The person the agent was working for lost access to this workspace.",
  hosting_off: "Web hosting was turned off on this server.",
  services_off: "Container services were turned off on this server.",
  schedule_changed: "The schedule was changed while the request was waiting.",
  schedule_deleted: "The schedule it would have changed was deleted.",
  site_changed: "The web app was changed while the request was waiting.",
  site_deleted: "The web app it was about was deleted.",
  service_changed: "The service was changed while the request was waiting.",
  service_deleted: "The service it would have changed was deleted.",
}

export function requestCancelledText({ record, usernames }: Pick<Approval, "record" | "usernames">, isScheduled: boolean): string {
  const cancelled = record?.cancelled
  if (!cancelled) return ""
  const { error, sessionEnded, userId, itemId } = cancelled
  const session = isScheduled ? "run" : "session"
  if (itemId) {
    const item = record.items.find((x) => x.id === itemId)
    const what = item ? `${item.kind === "credential" ? "Credential" : "Connector"} “${item.name}”` : "A credential or connector it asked for"
    return `${what} was turned off for this workspace, deleted or restricted.`
  }
  if (!error) return userId ? `${usernames[userId]} aborted the ${session}.` : `The ${session} ended.`
  return (!sessionEnded && REQUEST_CANCELLED_TEXT[error]) || `The ${session} was stopped because ${errorText(error)}.`
}

export const SUBAGENT_STATUS_LABELS: Record<SubagentStatus, string> = {
  running: "Working",
  completed: "Done",
  max_turns_reached: "Reached its step limit",
  cancelled: "Stopped",
  interrupted: "Stopped early",
  halted: "Stopped by the safety check",
  failed: "Failed",
  aborted: "Aborted",
}

const SUBAGENT_STOP_TEXT: Record<string, string> = {
  cancelled_by_user: "Stopped",
  cancelled_by_parent: "Cancelled by the agent",
  phase_changed: "Stopped when the session changed mode",
  mode_changed: "Stopped when the session switched to Execution mode",
  session_closed: "Stopped when the session was closed",
  session_aborted: "Stopped when the session was aborted",
  actor_handoff: "Stopped when another member took over",
  max_runtime_exceeded: "Stopped after running past its time limit",
  classifier_halted: "Stopped by the safety check",
  daemon_restarted: "Stopped because hortus restarted",
  max_runtime: "Stopped because the agent reached the session's time limit",
  parent_classifier_halted: "Stopped when the safety check paused the agent",
  interrupted: "Stopped together with the agent",
  context_full: "Failed because its conversation grew too long for the model",
}

export const subagentOutcomeText = (status: SubagentStatus, error: string | null) =>
  status === "completed" || !error
    ? SUBAGENT_STATUS_LABELS[status]
    : (SUBAGENT_STOP_TEXT[error] ?? `${SUBAGENT_STATUS_LABELS[status]} because ${errorText(error)}`)

export const ownerProblemText = (problem: "user_disabled" | "no_active_admin", what: string) =>
  problem === "user_disabled"
    ? `The workspace owner's account was disabled, so its ${what} can't run.`
    : `This group has no active Workspace Admin, so its ${what} can't run until a System Admin assigns one.`

export const ownerRestoredText = (problem: "user_disabled" | "no_active_admin", what: string) =>
  `It stopped because ${problem === "user_disabled" ? "the workspace owner's account was disabled" : "the group had no active Workspace Admin"}. Once a Workspace Admin starts it, the ${what} come back.`

const WEB_ERROR_TEXT: Record<string, string> = {
  credential_revoked: "A credential it uses was turned off or deleted, so hortus turned the app off. Check its credentials, then turn it back on.",
  quota_exceeded: "The workspace ran out of disk space. Free up space, then start the web sandbox again.",
  host_disk_low: "The hortus server is low on disk space. Ask a System Admin to free some up, then start the web sandbox again.",
  vm_crash_loop: "The web sandbox crashed several times in a row and was stopped. Check the app logs, then start it again.",
  mux_protocol_violation: "The web sandbox sent unexpected data and was stopped as a precaution. Start it again; if it happens again, check what the apps run.",
  user_disabled: ownerProblemText("user_disabled", "apps"),
  no_active_admin: ownerProblemText("no_active_admin", "apps"),
  stopped_manually: "A Workspace Admin stopped it.",
  stopped_by_system_admin: "A System Admin stopped it.",
  turned_off_by_system_admin: "A System Admin turned this app off. A Workspace Admin can turn it back on.",
  hosting_off: "Web hosting is turned off on this hortus server. A System Admin can turn it on by setting web.base_domain in hortusd.json.",
  pool_full: "All web sandboxes on this server are in use, so these apps can't start. Try again later, or ask a System Admin to raise vm.max_web.",
  boot_failed: "The web sandbox could not start. Try again; if it keeps failing, ask a System Admin to check the hortusd log.",
  relay_quota_exceeded: "Paused because the Relay published app limit was reached. Turn off or swap another app to free a slot.",
  relay_blocked_sni:
    "Paused because the Relay's operator blocks this app's address. Change the address, or ask a System Admin to contact the operator, then turn the app back on.",
  relay_public_requires_verification:
    "Public apps require account verification on your Relay before they can be published. Switch this app to Private, or ask a System Admin to verify the Relay account, then turn the app back on.",
}

export const webErrorText = (error: string) => WEB_ERROR_TEXT[error] ?? `It stopped because ${errorText(error)}.`

const imageProblemText = (problem: string) =>
  `The sandbox image on the hortus server is ${problem}. Ask a System Admin to run “hortus image build” there, then start the service sandbox again.`

const SERVICE_ERROR_TEXT: Record<string, string> = {
  credential_revoked:
    "A credential it uses was turned off or deleted, so hortus turned the service off. Data in volumes is kept. Check its credentials, then turn it back on.",
  image_pull_failed:
    "The last image download failed. Its logs show the details. Check the image name and the registry sign-in in its settings, then restart the service or update its image.",
  disk_reset: "The services disk was reset, so this service was turned off and its volumes were deleted. Add volumes again, then turn it on.",
  quota_exceeded: "The workspace ran out of disk space. Free up space, then start the service sandbox again.",
  host_disk_low: "The hortus server is low on disk space. Ask a System Admin to free some up, then start the service sandbox again.",
  vm_crash_loop: "The service sandbox crashed several times in a row and was stopped. Check the service logs, then start it again.",
  mux_protocol_violation:
    "The service sandbox sent unexpected data and was stopped as a precaution. Start it again; if it happens again, check what the services run.",
  service_disk_fsck_failed:
    "The disk that holds the volumes is damaged and couldn't be repaired automatically. Ask a System Admin whether a backup exists before resetting it.",
  user_disabled: ownerProblemText("user_disabled", "services"),
  no_active_admin: ownerProblemText("no_active_admin", "services"),
  stopped_manually: "A Workspace Admin stopped it.",
  stopped_by_system_admin: "A System Admin stopped it. A Workspace Admin can start it again.",
  services_off: "Container services are turned off on this hortus server.",
  pool_full: "All service sandboxes on this server are in use, so these services can't start. Try again later, or ask a System Admin to raise vm.max_service.",
  image_missing: imageProblemText("missing files"),
  image_outdated: imageProblemText("out of date"),
  boot_failed: "The service sandbox could not start. Try again; if it keeps failing, ask a System Admin to check the hortusd log.",
}

export const SERVICE_STATE_TEXT: Record<ServiceProcess["state"], string> = {
  starting: "starting",
  updating: "downloading an image",
  running: "running",
  crash_loop: "keeps crashing and was not restarted again",
}

export const notRestartedText = (name: string, process: ServiceProcess | null) =>
  `${name} was not restarted because its image could not be downloaded.${process?.state === "running" ? " The previous version keeps running." : ""}`

export const serviceErrorText = (error: string) => SERVICE_ERROR_TEXT[error] ?? `It stopped because ${errorText(error)}.`

export const RELAY_SETTING_LABELS: Record<keyof RelaySettings, string> = {
  ssh: "SSH over port 443",
  publicApps: "Public edge caching & custom domains",
  sharedCertificate: "Wildcard HTTPS for private apps",
}

const DOMAIN_ERROR_TEXT: Record<DomainError, string> = {
  dns_txt_missing: "The verification TXT record wasn't found, or it has another value. Add the TXT record below and check again in a minute.",
  dns_target_mismatch: "DNS doesn't point to the Relay yet. Update your CNAME or A/AAAA records to match the ones below.",
  dns_mixed_ips: "DNS returns addresses of other servers as well as the Relay's. Remove old A/AAAA records at your DNS provider.",
  domain_in_use:
    "This domain is currently active on another hortus server. To transfer it here, remove that server's verification TXT record and keep the one below in place.",
  domain_reclaimed:
    "Another hortus server verified that it owns this domain and took it over. To get it back, add your verification TXT record again, then activate the domain.",
  caa_forbidden: "The domain's CAA records in DNS block its HTTPS certificate. Update them to allow the Relay's certificate authority.",
  acme_failed:
    "The Relay couldn't get an HTTPS certificate for this domain and keeps trying. Check that DNS leads straight to the Relay, without a proxy such as Cloudflare's. If this lasts for more than a day, ask a System Admin.",
  acme_rate_limited: "Too many HTTPS certificates were requested for this domain recently. The Relay tries again by itself.",
  txt_expiring: "The verification TXT record is missing. Add it again within 7 days to keep HTTPS renewing.",
  blocked_domain: "The Relay's operator blocks this domain. Use another one, or ask a System Admin to contact the operator.",
  custom_domains_disabled:
    "The Relay's plan doesn't include custom domains, so this one is paused. Ask a System Admin about the plan, then activate the domain again.",
  quota_exceeded:
    "The Relay's custom domain limit is full, so this one is paused. Pause another custom domain or ask a System Admin about the plan, then activate this one again.",
  invalid_domain: "The Relay doesn't allow this name. Use another domain.",
  duplicate_domain: "Another app on this server already uses this domain or its www address. Change that one first, then activate this domain again.",
  private_site_disallowed: "Custom domains are only available on public apps. Make the app public, then activate the domain again.",
}

export const domainErrorText = (error: DomainError) => DOMAIN_ERROR_TEXT[error]

const WWW_ERROR_TEXT: Partial<Record<DomainError, string>> = {
  domain_reclaimed:
    "Another hortus server verified that it owns this name and took it over. To get it back, add your verification TXT record again, then turn the redirect from www off and on again.",
  invalid_domain:
    "This name can't redirect, because this server or the Relay uses it for something else, such as a web app's address. Turn the redirect from www off. The domain without www isn't affected.",
}

export const wwwErrorText = (error: DomainError) => WWW_ERROR_TEXT[error] ?? domainErrorText(error)

const ADDRESS_ERROR_TEXT: Partial<Record<DomainError, string>> = {
  acme_failed: "The Relay couldn't get an HTTPS certificate for this address and keeps trying. If this lasts for more than a day, ask a System Admin.",
  caa_forbidden: "The CAA records in DNS don't allow the Relay to get an HTTPS certificate for this address. Ask a System Admin to change them.",
}

export const addressErrorText = (error: DomainError) => ADDRESS_ERROR_TEXT[error] ?? domainErrorText(error)

const SITE_REJECTION_TEXT: Record<SiteRejection, string> = {
  invalid_host: "The Relay doesn't accept this address. Change the app's address.",
  duplicate_host: "Another app already has this address on the Relay. Change the app's address.",
  web_hosting_disabled: "The Relay has no domain for this server's web apps. Ask a System Admin to enroll the server with the Relay again.",
  blocked_sni: "The Relay blocks this address. Change the app's address, or ask a System Admin to contact the Relay's operator.",
  public_requires_verification: "The Relay requires account verification before it serves public apps. Ask a System Admin to verify the Relay account.",
  quota_exceeded: "The Relay published app limit was reached. Turn off another app, or ask a System Admin about the plan.",
}

export const siteRejectionText = (reason: SiteRejection) => SITE_REJECTION_TEXT[reason]

const RECORDS_LIMIT = "The Relay's limit on DNS records for certificates was reached."
const NO_CERTIFICATE: [string, string] = ["Getting the certificate failed.", "The hortusd log says why."]
const CHECK_RECORDS = "Check that the address's DNS records lead to the Relay. The hortusd log has the authority's own words."
const CERTIFICATE_ERROR_TEXT: Record<string, [reason: string, forSystemAdmins?: string]> = {
  "tls-alpn-01_failed": ["The certificate authority couldn't check that the address leads to this server.", CHECK_RECORDS],
  "dns-01_failed": ["The certificate authority couldn't check that the address belongs to this server.", CHECK_RECORDS],
  caa: [
    "The CAA records in DNS don't allow this certificate authority to give out the certificate.",
    "Remove them, or add the ones that hortus relay caa prints on the server.",
  ],
  rateLimited: ["A limit of the certificate authority was reached.", "The hortusd log says which one."],
  unreachable: ["This server can't reach the certificate authority.", "Check its internet connection and firewall."],
  timeout: ["The certificate authority took too long.", "If this lasts, its status page may say why."],
  externalAccountRequired: [
    "The certificate authority only works with accounts that were set up with it in advance, which hortus doesn't support.",
    "Choose another one with relay.acme.directory_url.",
  ],
  weak_chain: ["The certificate authority only offers certificates that browsers stop trusting.", "Choose another one with relay.acme.directory_url."],
  relay_timeout: ["The Relay didn't say in time that it had published the DNS record for the certificate.", "If this lasts, ask the Relay's operator."],
  dns01_backend_error: ["The Relay couldn't publish the DNS record for the certificate.", "If this lasts, ask the Relay's operator."],
  dns01_rate_limited: [RECORDS_LIMIT],
  dns01_limit_exceeded: [RECORDS_LIMIT],
  closed: ["The connection to the Relay was lost in the meantime."],
}

export const certificateErrorReason = (code: string) => (CERTIFICATE_ERROR_TEXT[code] ?? NO_CERTIFICATE)[0]
export const certificateErrorText = (code: string) => (CERTIFICATE_ERROR_TEXT[code] ?? NO_CERTIFICATE).join(" ")

export function leftSettingText({ setting, value, former }: LeftSetting, configFile: string): string {
  const isConsole = setting === "console.base_url"
  const things = isConsole ? "the Console" : "web apps"
  if (former === undefined) {
    const [it, to] = isConsole ? ["it", "another address"] : ["them", "a domain of your own, or to null to turn web hosting off,"]
    const unreachable = `Nobody can open ${things} ${isConsole ? "at" : "under"} ${value} while the Relay is off.`
    return `${unreachable} To use ${it} without the Relay, set ${setting} in ${configFile} to ${to} and restart hortusd.`
  }
  const effect = value ? `where nobody can open ${things} while the Relay is off` : "which turns web hosting off"
  return `Before you restart hortusd, set ${setting} in ${configFile} back to ${former}. It was changed to ${value}, ${effect}.`
}

const upTo = (count: number, thing: string) => `up to ${count} ${thing}${count === 1 ? "" : "s"}`

export function planLimits({ maxApps, publicApps, customDomains, maxCustomDomains }: RelayPlan): string[] {
  return [
    ...(maxApps ? [upTo(maxApps, "web app")] : []),
    ...(publicApps ? [] : ["no public apps"]),
    ...(!customDomains ? ["no custom domains"] : maxCustomDomains ? [upTo(maxCustomDomains, "custom domain")] : []),
  ]
}

export const roleInPreset = (role: LlmRole, presetName: string) => `${LLM_ROLE_LABELS[role]} in “${presetName}”`

const CHECK_STATUS_TEXT: Record<CheckStatus, (found: string, acted: string) => string> = {
  ok: () => "Check passed",
  failed: (found) => found,
  triggered: (found, acted) => `${found} and ${acted}`,
  suppressed_threshold: (found) => `${found}; waiting for more failed checks in a row before acting`,
  suppressed_overlap: () => "Didn't act: the previous run is still going",
  suppressed_transition: (found) => `${found}; already acted, waiting for a check to pass first`,
  suppressed_cooldown: (found) => `${found}; waiting before acting again`,
  suppressed_daily_cap: (found) => `${found}; today's limit of actions is reached`,
  suppressed_paused: () => "Didn't act: hortus is paused",
  suppressed_budget: () => "Didn't act: today's spending limit is reached",
  suppressed_config_invalid: () => "Didn't act: the run couldn't start",
  skipped_vm_busy: () => "Skipped: the check sandbox was busy",
  skipped_quota: () => "Skipped: the workspace is over its disk quota",
  skipped_disk_low: () => "Skipped: the server is low on disk space",
  check_error: () => "The check could not run",
}

export function checkStatusText(status: CheckStatus, context: { mode?: ScheduleMode; kind?: CheckKind } = {}): string {
  const found = context.kind === "data_source" ? "Found new items" : "Found a problem"
  const acted = context.mode === "script" ? "notified the admins" : context.mode ? "started a run" : "acted"
  return CHECK_STATUS_TEXT[status](found, acted)
}

const EXIT_CODE_HINTS: Record<number, string> = {
  126: "the command is not executable",
  127: "command not found",
  137: "killed, often because it ran out of memory",
  143: "stopped by the system",
}

export const exitCodeHint = (code: number | null) => (code === null ? undefined : EXIT_CODE_HINTS[code])

export const stoppedText = (signal: string | null) =>
  signal === "SIGKILL" ? "Stopped: it was killed, often because it ran out of memory" : "Stopped by the system before it finished"

const SCHEDULE_ERROR_TEXT: Record<string, string> = {
  credential_revoked: "A credential it uses was removed or is no longer allowed here, so hortus turned it off. Fix its credentials, then turn it on.",
  resource_revoked: "A connector or data source it uses was removed or is no longer allowed here, so hortus turned it off. Fix its settings, then turn it on.",
}

export const scheduleErrorText = (error: string) => SCHEDULE_ERROR_TEXT[error] ?? error.replaceAll("_", " ")

export const cwdGoneText = (cwd: string) => `The session's working folder ${workspacePath(cwd)} no longer exists, so the agent now works from /workspace.`

export const slashErrorText = (error: string) => `The skill in this message could not be started, so the agent is waiting for your reply. ${error}`

export const queuedSkillText = (reason: string) => `No skill was started, so the agent got this message as plain text. ${reason}`
