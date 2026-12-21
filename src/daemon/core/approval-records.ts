import type { ApprovalPayload, ApprovalRecord, RequestedItem, ScheduleSpec, ServiceSpec, WebSiteSpec } from "../../shared/model.ts"
import type { Ctx } from "../context.ts"
import { nowIso } from "../crypto.ts"
import { json } from "../db/index.ts"
import type { ApprovalRow, CredentialRow, McpServerRow, SessionRow, VolumeRow, WorkspaceRow } from "../db/rows.ts"
import { scrubberOf } from "../engine/scrub.ts"
import { getSite } from "../web/sites.ts"
import { eligible, getLabeled, getWorkspace, type AclKind } from "./acl.ts"
import { credentialEnv } from "./resources.ts"

export type Ref = { kind: "credential" | "mcp_server"; id: string }

export const refs = (credentialIds: string[] = [], mcpServerIds: string[] = []): Ref[] => [
  ...credentialIds.map((id) => ({ kind: "credential" as const, id })),
  ...mcpServerIds.map((id) => ({ kind: "mcp_server" as const, id })),
]

const scheduleRefs = (s?: Pick<ScheduleSpec, "credentialIds" | "mcpServerIds" | "checkCredentialIds">): Ref[] => [
  ...refs(s?.credentialIds, s?.mcpServerIds),
  ...refs(s?.checkCredentialIds),
]

const serviceRefs = (s?: ServiceSpec): Ref[] => [...refs(s?.credentialIds), ...refs(s?.registryCredentialId ? [s.registryCredentialId] : [])]

type Specs = { schedule?: ScheduleSpec; site?: WebSiteSpec; service?: ServiceSpec }

const specRefs = ({ schedule, site, service }: Specs): Ref[] => [...scheduleRefs(schedule), ...refs(site?.credentialIds), ...serviceRefs(service)]

export function payloadRefs(p: ApprovalPayload): Ref[] {
  return [...refs(p.credentialIds, p.mcpServerIds), ...refs(p.credentialId ? [p.credentialId] : [], p.mcpServerId ? [p.mcpServerId] : []), ...specRefs(p)]
}

function currentItem(ctx: Ctx, kind: RequestedItem["kind"], id: string): RequestedItem | undefined {
  if (kind === "credential") {
    const row = ctx.db.get<CredentialRow>("SELECT * FROM credentials WHERE id = ?", id)
    if (!row) return undefined
    const detail = row.kind === "env" ? credentialEnv(ctx, row).map((entry) => entry.key) : json<string[]>(row.target_domains)
    return { id, kind, name: row.name, description: row.description, detail: detail.join(", "), credentialKind: row.kind }
  }
  if (kind === "mcp_server") {
    const row = ctx.db.get<McpServerRow>("SELECT * FROM mcp_servers WHERE id = ?", id)
    return row && { id, kind, name: row.name, description: row.description, detail: row.url, integrity: row.integrity }
  }
  const row =
    kind === "web_site"
      ? getSite(ctx, id)
      : kind === "volume"
        ? ctx.db.get<VolumeRow>("SELECT * FROM workspace_volumes WHERE id = ?", id)
        : getLabeled(ctx, "data_source", id)
  return row && { id, kind, name: row.name, description: "", detail: "" }
}

export function everyMemberMaySee(ctx: Ctx, w: WorkspaceRow, kind: AclKind | RequestedItem["kind"], id: string): boolean {
  if (kind === "web_site" || kind === "volume") return true
  const resource = getLabeled(ctx, kind, id)
  return !resource || eligible(ctx, w, kind, resource)
}

export function describeRequest(ctx: Ctx, payload: ApprovalPayload, w?: WorkspaceRow, kept?: ApprovalRecord, decided: Specs = {}): ApprovalRecord {
  const { schedule, site, service } = payload
  const before: Specs = { schedule: schedule?.target?.before, site: site?.target?.before, service: service?.target?.before }
  const schedules = [schedule, before.schedule, decided.schedule].filter((spec) => !!spec)
  const services = [service, before.service, decided.service].filter((spec) => !!spec)
  const mentioned = [
    ...payloadRefs(payload),
    ...specRefs(before),
    ...specRefs(decided),
    ...schedules.flatMap((spec) => (spec.checkWebSiteId ? [{ kind: "web_site" as const, id: spec.checkWebSiteId }] : [])),
    ...schedules.flatMap((spec) => (spec.checkDataSourceId ? [{ kind: "data_source" as const, id: spec.checkDataSourceId }] : [])),
    ...services.flatMap((spec) => spec.mounts).flatMap((mount) => (mount.volumeId ? [{ kind: "volume" as const, id: mount.volumeId }] : [])),
  ]
  const kinds = new Map(mentioned.map((ref) => [ref.id, ref.kind]))
  const describe = (id: string, kind: RequestedItem["kind"]) =>
    (!w || everyMemberMaySee(ctx, w, kind, id) ? currentItem(ctx, kind, id) : undefined) ?? kept?.items.find((item) => item.id === id) ?? []
  return {
    items: [...kinds].flatMap(([id, kind]) => describe(id, kind)),
    edits: {},
    read: kept?.read,
    webDomain: payload.site ? (ctx.config.web.base_domain ?? kept?.webDomain) : undefined,
  }
}

type Closing = { status: "approved" | "rejected" | "voided"; decidedBy?: string; reason?: string } & Partial<
  Pick<ApprovalRecord, "edits" | "schedule" | "site" | "siteOff" | "service" | "cancelled">
>

export function closeApproval(ctx: Ctx, session: SessionRow, approval: ApprovalRow, { status, decidedBy, reason, ...outcome }: Closing): void {
  const kept = approval.record ? json<ApprovalRecord>(approval.record) : undefined
  const record = { ...describeRequest(ctx, json(approval.payload), getWorkspace(ctx, session.workspace_id), kept, outcome), ...outcome }
  ctx.db.run(
    "UPDATE approvals SET status = ?, decided_by_user_id = ?, reason = ?, decided_at = ?, record = ? WHERE id = ?",
    status,
    decidedBy ?? null,
    reason || null,
    nowIso(),
    JSON.stringify(scrubberOf(ctx, session.id).scrub(record)),
    approval.id,
  )
}
