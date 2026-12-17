import type { Duplex } from "node:stream"

import { SERVICE_DOMAIN } from "../../shared/services.ts"
import { serviceErrorText } from "../../shared/wording.ts"
import { connectImageCache, imageCacheServes } from "../containers/mirror.ts"
import { MIRROR_IP, MIRROR_PORT } from "../containers/registries.ts"
import type { Ctx } from "../context.ts"
import { egressFor } from "../core/egress.ts"
import { json } from "../db/index.ts"
import type { ServiceRow } from "../db/rows.ts"
import { conflict } from "../errors.ts"
import type { Egress } from "../net/http.ts"
import { ChannelSocket, type MuxChannel } from "../ssh/mux.ts"
import type { VmKind } from "../vm/vm.ts"

export const MAX_STREAMS = 512
const MAX_OTHER_STREAMS = 256
const SUBNET = "198.18.1."
const ADDRESSES = 254
const REUSE_AFTER_MS = 10_000

export type ServiceAddresses = { next: number; taken: Map<string, { serviceId: string; freed: number | null }> }
export type ServiceStream = { workspaceId: string; serviceId: string; name: string; port: number; web: boolean; close(): void }
type Client = "web" | "other"

const enabledService = (ctx: Ctx, workspaceId: string, column: "id" | "name", value: string) =>
  ctx.db.get<ServiceRow>(`SELECT * FROM workspace_services WHERE workspace_id = ? AND ${column} = ? AND enabled = 1`, workspaceId, value)

export function serviceNameOf(host: string): string | null {
  const name = host.toLowerCase().replace(/\.$/, "")
  return name.endsWith(`.${SERVICE_DOMAIN}`) ? name.slice(0, -SERVICE_DOMAIN.length - 1) : null
}

export function serviceAddress(ctx: Ctx, workspaceId: string, host: string): string | null {
  const name = serviceNameOf(host)
  const service = ctx.config.services.enabled && name ? enabledService(ctx, workspaceId, "name", name) : undefined
  if (!service) return null
  let addresses = ctx.runtime.serviceAddresses.get(workspaceId)
  if (!addresses) ctx.runtime.serviceAddresses.set(workspaceId, (addresses = { next: 0, taken: new Map() }))
  const now = Date.now()
  for (const [ip, entry] of addresses.taken) {
    if (enabledService(ctx, workspaceId, "id", entry.serviceId)) {
      entry.freed = null
      if (entry.serviceId === service.id) return ip
    } else if (now - (entry.freed ??= now) > REUSE_AFTER_MS) addresses.taken.delete(ip)
  }
  for (let i = 0; i < ADDRESSES; i++) {
    const ip = `${SUBNET}${(addresses.next++ % ADDRESSES) + 1}`
    if (addresses.taken.has(ip)) continue
    addresses.taken.set(ip, { serviceId: service.id, freed: null })
    return ip
  }
  return null
}

export async function openServiceChannel(ctx: Ctx, workspaceId: string, service: ServiceRow | undefined, port: number, client: Client): Promise<MuxChannel> {
  if (!service) throw conflict("There is no service turned on with that name in this workspace.")
  if (!json<number[]>(service.ports).includes(port))
    throw conflict(`The service ${service.name} doesn't list port ${port}. Add it to the service's ports first.`)
  const state = ctx.runtime.serviceVms.get(workspaceId)
  const mux = state?.status === "running" ? state.handle?.mux : null
  if (!mux) throw conflict(state?.error ? serviceErrorText(state.error) : "The service sandbox isn't running.")
  const others = [...ctx.runtime.serviceStreams].filter((stream) => stream.workspaceId === workspaceId && !stream.web).length
  if (mux.size >= MAX_STREAMS || (client === "other" && others >= MAX_OTHER_STREAMS))
    throw conflict("Too many connections to this workspace's services are open.")
  const stream: ServiceStream = { workspaceId, serviceId: service.id, name: service.name, port, web: client === "web", close: () => {} }
  ctx.runtime.serviceStreams.add(stream)
  try {
    const channel = await mux.open({ kind: "tcp", conn: 0, port, service: service.id })
    if (!ctx.runtime.serviceStreams.has(stream)) {
      channel.close()
      throw conflict("The service sandbox was stopped.")
    }
    stream.close = () => channel.close()
    channel.onClosed = () => ctx.runtime.serviceStreams.delete(stream)
    return channel
  } catch (error) {
    ctx.runtime.serviceStreams.delete(stream)
    throw error
  }
}

export function serviceByHost(ctx: Ctx, workspaceId: string, host: string): ServiceRow | undefined {
  const name = serviceNameOf(host)
  return name ? enabledService(ctx, workspaceId, "name", name) : undefined
}

async function connectInternal(ctx: Ctx, workspaceId: string, kind: VmKind, ip: string, port: number): Promise<Duplex> {
  if (ip === MIRROR_IP && port === MIRROR_PORT && imageCacheServes(ctx, kind)) return connectImageCache(ctx, workspaceId)
  const serviceId = kind === "service" ? undefined : ctx.runtime.serviceAddresses.get(workspaceId)?.taken.get(ip)?.serviceId
  const service = serviceId ? enabledService(ctx, workspaceId, "id", serviceId) : undefined
  return new ChannelSocket(await openServiceChannel(ctx, workspaceId, service, port, kind === "web" ? "web" : "other"))
}

const EGRESS = { execution: "workspace", check: "workspace", shell: "shell", web: "web", service: "service" } as const

export function sandboxEgress(ctx: Ctx, kind: keyof typeof EGRESS, workspaceId: string): Egress {
  return {
    ...egressFor(ctx, { allow: EGRESS[kind], workspaceId }),
    internal: {
      address: (host) => (kind === "service" ? null : serviceAddress(ctx, workspaceId, host)),
      connect: (ip, port) => connectInternal(ctx, workspaceId, kind, ip, port),
    },
  }
}

export function closeServiceStreams(ctx: Ctx, match: (stream: ServiceStream) => boolean): void {
  for (const stream of [...ctx.runtime.serviceStreams]) {
    if (!match(stream)) continue
    ctx.runtime.serviceStreams.delete(stream)
    stream.close()
  }
}

export function recheckServiceStreams(ctx: Ctx): void {
  closeServiceStreams(ctx, (stream) => {
    const service = enabledService(ctx, stream.workspaceId, "id", stream.serviceId)
    return !service || service.name !== stream.name || !json<number[]>(service.ports).includes(stream.port)
  })
}
