import { filledEnv, SERVICE_FIELD_LABELS, serviceAddresses } from "@shared/services"
import { workspacePath } from "@shared/skills"
import { CHECK_KIND_LABEL, checkSummary, triggerText } from "./checks"
import { plural } from "./format"
import { CACHE_MODE } from "./relay"
import { describeRule, nextRuns, NO_RUNS, ruleReadable, runTime, startText, type RuleSpec } from "./rrule"
import { volumeName } from "./services"
import type { ID, ScheduleSpec, ServiceMount, ServiceSpec, WebSiteSpec } from "./types"

type Named = { id: ID; name: string }
export type Names = { known: Named[]; missing: string }
export const UNSEEN_CREDENTIAL = "a credential you can't see"
export const GONE_CREDENTIAL = "a credential that was deleted or is hidden from you"
export const UNSEEN_ACCESS = "a credential or connector you can't see"
export const GONE_ACCESS = "a credential or connector that was deleted or is hidden from you"
export type SettingItem = { id: string; text: string; added?: string; removed?: string }
export type SettingValue = string | SettingItem[] | null
export type SettingRow<S> = { label: string; text: (settings: S, comparedWith: S) => SettingValue; none?: string; mono?: boolean }

export const PROMPT_LABEL = "What each run is told to do"
export const MODE_NAME = { plan: "Plan", execution: "Execution", script: "Notify only" } as const
export const repeats = (spec: RuleSpec) => `${describeRule(spec)}, starting ${startText(spec.dtstart)}`

const named =
  ({ known, missing }: Names) =>
  (ids: ID[]): SettingItem[] =>
    ids.map((id) => ({ id, text: known.find((x) => x.id === id)?.name ?? missing }))

const repeatsUnlike = (spec: ScheduleSpec, comparedWith: ScheduleSpec) => {
  const exact = ({ rrule, dtstart }: RuleSpec) => `${rrule}, from ${dtstart}`
  const alike = repeats(spec) === repeats(comparedWith) && exact(spec) !== exact(comparedWith)
  return alike ? `${repeats(spec)} (${exact(spec)})` : repeats(spec)
}

const DEFAULT_CACHE = "static_assets"

type Switchable = { enabled?: boolean }
export const withSwitch = <S>(rows: SettingRow<S>[]): SettingRow<S & Switchable>[] => [
  ...rows,
  { label: "Turned on", text: ({ enabled }: Switchable) => (enabled === false ? "No" : "Yes") },
]

const lines = (texts: string[]): SettingItem[] => texts.map((text) => ({ id: text, text }))

export function siteRows(names: Names, webDomain: string | null | undefined): SettingRow<WebSiteSpec>[] {
  const credentials = named(names)
  return [
    { label: "Name", text: (s) => s.name, mono: true },
    { label: "Start command", text: (s) => s.command, mono: true },
    { label: "Folder", text: (s) => workspacePath(s.cwd === "." ? "" : s.cwd), mono: true },
    { label: "Port", text: (s) => (Number.isFinite(s.port) ? String(s.port) : "Not filled in"), mono: true },
    { label: "Address", text: (s) => (s.subdomain ? [s.subdomain, webDomain].filter(Boolean).join(".") : "An address made from the name") },
    { label: "Who can open it", text: (s) => (s.visibility === "public" ? "Anyone with the link" : "Workspace members") },
    {
      label: "Edge caching",
      text: (s, comparedWith) =>
        [s, comparedWith].some(({ cacheMode = DEFAULT_CACHE }) => cacheMode !== DEFAULT_CACHE) ? CACHE_MODE[s.cacheMode ?? DEFAULT_CACHE].label : null,
    },
    { label: "Credentials", text: (s) => credentials(s.credentialIds) },
  ]
}

export function serviceRows(names: Names): SettingRow<ServiceSpec>[] {
  const credentials = named(names)
  const volumes = (s: ServiceSpec, comparedWith: ServiceSpec): SettingItem[] =>
    s.mounts.map((mount) => {
      const name = volumeName(names.known, mount)
      const sameVolume = (m: ServiceMount) => volumeName(names.known, m) === name
      const text = `${name}${mount.volumeId ? "" : " (new)"} at ${mount.mountPath}${mount.readOnly ? " (read-only)" : ""}`
      const moved = comparedWith.mounts.some(sameVolume)
      return {
        id: `${name} ${mount.mountPath}`,
        text,
        added: moved ? "Changed to" : mount.volumeId ? "Attached, keeps its data" : "New volume",
        removed: moved ? "Changed from" : "Detached, its data is kept",
      }
    })
  const variables = (s: ServiceSpec, comparedWith: ServiceSpec): SettingItem[] =>
    filledEnv(s.env).map(({ key, value }) => ({
      id: key,
      text: `${key}=${value}`,
      ...(comparedWith.env.some((entry) => entry.key === key) ? { added: "Changed to", removed: "Changed from" } : {}),
    }))
  const orDefault = (text: string) => text || "Default of the image"
  return [
    { label: SERVICE_FIELD_LABELS.name, text: (s) => s.name, mono: true },
    { label: SERVICE_FIELD_LABELS.image, text: (s) => s.image, mono: true },
    { label: SERVICE_FIELD_LABELS.registry, text: (s) => (s.registryCredentialId ? credentials([s.registryCredentialId]) : []), none: "None (public image)" },
    { label: "Address", text: (s) => lines(serviceAddresses({ ...s, ports: s.ports.filter(Number.isFinite) })), none: "Accepts no connections", mono: true },
    { label: SERVICE_FIELD_LABELS.mounts, text: volumes, none: "None. Its data is temporary.", mono: true },
    { label: SERVICE_FIELD_LABELS.env, text: variables, mono: true },
    { label: SERVICE_FIELD_LABELS.credentials, text: (s) => credentials(s.credentialIds) },
    { label: SERVICE_FIELD_LABELS.command, text: (s) => orDefault(s.command), mono: true },
    { label: SERVICE_FIELD_LABELS.entrypoint, text: (s) => orDefault(s.entrypoint), mono: true },
    { label: SERVICE_FIELD_LABELS.healthcheck, text: (s) => s.healthcheck || "None", mono: true },
    { label: SERVICE_FIELD_LABELS.memory, text: (s) => (s.memoryMb ? `${s.memoryMb} MB` : "None") },
    { label: SERVICE_FIELD_LABELS.grace, text: (s) => plural(s.stopGraceS, "second") },
  ]
}

export function scheduleRows(names: Names, checked: { webSites: Named[]; dataSources: Named[]; hidden?: string }): SettingRow<ScheduleSpec>[] {
  const access = named(names)
  const check = (s: ScheduleSpec) => `${CHECK_KIND_LABEL[s.checkKind]}${s.checkKind === "none" ? "" : `: ${checkSummary(checked, s, checked.hidden)}`}`
  return [
    { label: "Name", text: (s) => s.name },
    { label: "Check first", text: check },
    { label: "Command uses", text: (s) => (s.checkKind === "command" ? access(s.checkCredentialIds) : null), none: "No credentials" },
    { label: "When to act", text: (s) => (s.checkKind === "none" ? null : triggerText(s)) },
    { label: "What a run does", text: (s) => (s.mode === "script" ? "Only notifies the Workspace Admins" : `Starts in ${MODE_NAME[s.mode]} mode`) },
    { label: PROMPT_LABEL, text: (s) => (s.mode === "script" ? null : s.prompt) },
    { label: "Repeats", text: repeatsUnlike },
    { label: "Time limit", text: (s) => (s.mode === "script" ? null : `${s.maxRuntimeMin} minutes per run`) },
    { label: "Access", text: (s) => (s.mode === "script" ? null : access([...s.credentialIds, ...s.mcpServerIds])), none: "No credentials or connectors" },
  ]
}

export const nextRunsRow = ({ checkKind }: ScheduleSpec): SettingRow<ScheduleSpec & Switchable> => ({
  label: checkKind === "none" ? "Next runs" : "Next checks",
  text: (s) =>
    s.enabled === false
      ? "None while it's turned off"
      : nextRuns(s, 5)
          .map((run) => runTime(run, s.tzid))
          .join(" · ") || (ruleReadable(s) ? NO_RUNS : "None"),
})

const same = (a: SettingValue, b: SettingValue) => {
  const key = (value: SettingValue) =>
    !Array.isArray(value)
      ? value
      : value
          .map((item) => `${item.id}\n${item.text}`)
          .toSorted()
          .join("\n\n")
  return key(a) === key(b)
}

export const changedRows = <S>(rows: SettingRow<S>[], before: S, after: S) =>
  rows.flatMap((row) => {
    const [from, to] = [row.text(before, after), row.text(after, before)]
    return same(from, to) ? [] : [{ row, from, to }]
  })
