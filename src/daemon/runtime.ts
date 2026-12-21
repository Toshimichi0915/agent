import type { SecureContext } from "node:tls"
import { RateLimiterMemory } from "rate-limiter-flexible"
import type { Agent } from "undici"

import type { Mode, RelaySaved, Scope } from "../shared/model.ts"
import type { ImageCache } from "./containers/mirror.ts"
import type { ProcessLog } from "./core/process-logs.ts"
import type { SearchRequest } from "./core/search-requests.ts"
import type { CheckVm } from "./engine/checkvm.ts"
import type { ModelCatalogCache } from "./llm/catalog.ts"
import type { DnsTransport } from "./net/dns.ts"
import { Connections } from "./net/http.ts"
import type { RelayClient } from "./relay/client.ts"
import type { ServiceAddresses, ServiceStream } from "./services/network.ts"
import type { ServiceVm } from "./services/sandbox.ts"
import type { Shell } from "./ssh/shells.ts"
import type { Vm } from "./vm/vm.ts"
import type { WebStream, WebTicket, WebVm } from "./web/sandbox.ts"

export type SessionVm = { destroy(): void; bootGen?: number; kind?: Mode; vm?: Vm; exited?: boolean; lastUsed?: number; secrets?: string }
export type McpBinding = { signature: string; connection: { close(): void } }
export type SessionMcp = { close(): void; servers?: Map<string, McpBinding> }
export type LiveSubagent = {
  sessionId: string
  abort: AbortController
  background: boolean
  batch: string
  activeTool: { name: string; args: unknown } | null
  timer?: NodeJS.Timeout
  done?: Promise<void>
}
export type Turn = { abort: AbortController; again: boolean; done?: Promise<void>; started?: number; armTimeLimit?: () => void }
export type Scrubber = {
  add(label: string, values: string[]): void
  scrub<T>(value: T): T
  longest(): number
  trimCut(head: string, tail: string): [string, string]
}
export type CachedWebPage = {
  text: string
  finalUrl: string
  host: string
  bytes: number
  fetchedAt: number
  lastUsedAt: number
  nonText?: boolean
  formatType?: string
}
export type InspectSlot = { vm: Promise<Vm>; booted: Vm | null; lastUsed: number; busy: number; timer: NodeJS.Timeout | null }
export type DiskUsage = { workspace: number; cache: number; uploads: number; shell: number; services: number; shellHomes: Record<string, number> }

export function keyedLock<T>(locks: Map<string, Promise<unknown>>, key: string, task: () => Promise<T> | T): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve()
  const next = previous.then(task)
  const tail = next.catch(() => {})
  locks.set(key, tail)
  void tail.then(() => locks.get(key) === tail && locks.delete(key))
  return next
}

export type LoginVm = {
  id: string
  startedByUserId: string
  workspaceId: string | null
  targetCredentialId: string | null
  targetScope: Scope
  expiresAt: number
  guest: Promise<Pick<Vm, "exec" | "vnc" | "exited">> | null
  ticket: { value: string; sessionHash: string; expires: number } | null
  viewer: { close(): void } | null
  destroy(): void
}

export type Stream = {
  userId: string
  sessionHash: string
  send(event: string, data: unknown): void
  close(): void
}

export class Runtime {
  readonly sessionVms = new Map<string, SessionVm>()
  readonly inspectVms = new Map<string, InspectSlot>()
  readonly connections = new Connections()
  readonly dispatchers = new Map<string, Agent>()
  readonly platformTokens = new Map<string, { token: string; expires: number }>()
  readonly platformNames = new Map<string, string>()
  readonly dataSourceGenerations = new Map<string, number>()
  readonly threadAliases = new Map<string, string>()
  readonly triggerCursors = new Map<string, string>()
  readonly syncErrors = new Map<string, string>()
  readonly seenMessages = new Set<string>()
  readonly turns = new Map<string, Turn>()
  readonly subagents = new Map<string, LiveSubagent>()
  readonly subagentWaits = new Map<string, Set<() => void>>()
  readonly foregroundBatches = new Map<string, () => number>()
  readonly browserOwners = new Map<string, string>()
  readonly reportTimers = new Map<string, { at: number; timer: NodeJS.Timeout }>()
  readonly owedCompletions = new Set<string>()
  readonly scrubbers = new Map<string, Scrubber>()
  readonly webCache = new Map<string, Map<string, CachedWebPage>>()
  webCacheGen = 0
  readonly queueReasons = new Map<string, string>()
  readonly untitled = new Set<string>()
  dispatch: (sessionId: string) => void = () => {}
  slotFreed: () => void = () => {}
  readonly mutationGen = new Map<string, number>()
  readonly usage = new Map<string, { at: number; value: Promise<DiskUsage> }>()
  readonly arrivingUploadBytes = new Map<string, number>()
  hardBlocked: ReadonlySet<string> = new Set()
  relayAddresses: ReadonlySet<string> = new Set()
  readonly resolvedHosts = new Map<string, string[]>()
  egressOverrides: { transport?: DnsTransport; route?: (ip: string, port: number) => { host: string; port: number } } = {}
  readonly sessionMcp = new Map<string, SessionMcp>()
  readonly loginVms = new Map<string, LoginVm>()
  readonly loginBoots = new Map<string, string>()
  readonly streams = new Set<Stream>()
  readonly searchRequests = new Set<SearchRequest>()
  readonly searchLimiter = new RateLimiterMemory({ points: 60, duration: 60 })
  readonly deletingWorkspaces = new Set<string>()
  readonly shells = new Map<string, Shell>()
  shellSlots = 0
  readonly webVms = new Map<string, WebVm>()
  readonly webLocks = new Map<string, Promise<unknown>>()
  readonly siteLogs = new Map<string, ProcessLog>()
  readonly webStreams = new Set<WebStream>()
  readonly webTickets = new Map<string, WebTicket>()
  webSlots = 0
  readonly serviceVms = new Map<string, ServiceVm>()
  readonly serviceLocks = new Map<string, Promise<unknown>>()
  readonly serviceLogs = new Map<string, ProcessLog>()
  readonly serviceAddresses = new Map<string, ServiceAddresses>()
  readonly serviceStreams = new Set<ServiceStream>()
  imageCache: ImageCache | null = null
  readonly scheduleChecks = new Map<string, AbortController>()
  readonly checkVms = new Map<string, CheckVm>()
  readonly checkLocks = new Map<string, Promise<unknown>>()
  readonly clearingCache = new Set<string>()
  readonly checkQuotaNotices = new Map<string, number>()
  modelCatalog: ModelCatalogCache | null = null
  relay: RelayClient | null = null
  relayAfterRestart: RelaySaved | null = null
  readonly replacedRelayNames = new Set<string>()
  readonly acmeChallenges = new Map<string, SecureContext>()
  readonly acmeOrders = new Map<string, { directoryUrl: string; cancel: AbortController; done: Promise<void> }>()
  readonly tlsContexts = new Map<string, { sealedKey: Buffer; context: SecureContext }>()

  cancelScheduleCheck(scheduleId: string): void {
    this.scheduleChecks.get(scheduleId)?.abort()
  }

  evictSessionVm(sessionId: string): void {
    const vm = this.sessionVms.get(sessionId)
    if (!vm) return
    this.sessionVms.delete(sessionId)
    vm.destroy()
    this.slotFreed()
  }

  closeSessionMcp(sessionId: string): void {
    const mcp = this.sessionMcp.get(sessionId)
    this.sessionMcp.delete(sessionId)
    mcp?.close()
  }

  destroyInspectVm(workspaceId: string): void {
    const slot = this.inspectVms.get(workspaceId)
    if (!slot) return
    this.inspectVms.delete(workspaceId)
    if (slot.timer) clearTimeout(slot.timer)
    if (slot.booted) slot.booted.destroy()
    else
      void slot.vm.then(
        (vm) => vm.destroy(),
        () => {},
      )
  }

  destroyAllVms(): void {
    for (const sessionId of [...this.sessionVms.keys()]) this.evictSessionVm(sessionId)
    for (const workspaceId of [...this.inspectVms.keys()]) this.destroyInspectVm(workspaceId)
    this.destroyLoginVms(() => true)
  }

  bumpMutation(workspaceId: string): number {
    const next = (this.mutationGen.get(workspaceId) ?? 0) + 1
    this.mutationGen.set(workspaceId, next)
    return next
  }

  forgetPlatform(integrationId: string): void {
    for (const cache of [this.platformTokens, this.platformNames]) {
      for (const key of [...cache.keys()]) if (key.startsWith(`${integrationId}:`)) cache.delete(key)
    }
  }

  clearWebCache(sessionId?: string): void {
    this.webCacheGen++
    if (sessionId) this.webCache.delete(sessionId)
    else this.webCache.clear()
  }

  activeSubagents(sessionId: string, background?: boolean): number {
    let count = 0
    for (const run of this.subagents.values()) if (run.sessionId === sessionId && (background === undefined || run.background === background)) count++
    return count
  }

  cancelReport(sessionId: string): void {
    const report = this.reportTimers.get(sessionId)
    if (report) clearTimeout(report.timer)
    this.reportTimers.delete(sessionId)
  }

  killSession(sessionId: string): void {
    this.turns.get(sessionId)?.abort.abort()
    for (const run of this.subagents.values()) if (run.sessionId === sessionId) run.abort.abort()
    this.cancelReport(sessionId)
    this.evictSessionVm(sessionId)
    this.closeSessionMcp(sessionId)
    this.scrubbers.delete(sessionId)
    this.clearWebCache(sessionId)
    this.queueReasons.delete(sessionId)
  }

  destroyLoginVms(match: (vm: LoginVm) => boolean): void {
    for (const vm of [...this.loginVms.values()]) {
      if (!match(vm)) continue
      this.loginVms.delete(vm.id)
      vm.ticket = null
      vm.viewer?.close()
      vm.destroy()
      this.broadcast("changed", {}, (stream) => stream.userId === vm.startedByUserId)
    }
  }

  closeStreams(match: (stream: Stream) => boolean): void {
    for (const stream of [...this.streams]) {
      if (!match(stream)) continue
      this.streams.delete(stream)
      stream.close()
    }
  }

  broadcast(event: string, data: unknown, match: (stream: Stream) => boolean = () => true): void {
    for (const stream of this.streams) if (match(stream)) stream.send(event, data)
  }
}
