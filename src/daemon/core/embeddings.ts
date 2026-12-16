import { createHash, randomBytes } from "node:crypto"
import {
  closeSync,
  createReadStream,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  writeSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { Worker } from "node:worker_threads"
import { RateLimiterMemory } from "rate-limiter-flexible"
import type { Agent } from "undici"

import type { DataSourceReindexMode, DataSourceSearchState, DataSourceSearchStatus, SearchDegradedReason } from "../../shared/model.ts"
import type { Config, DataSourceEmbeddingConfig } from "../config.ts"
import type { Ctx } from "../context.ts"
import { openJson } from "../crypto.ts"
import type { SessionRow } from "../db/rows.ts"
import { ApiError, conflict, invalid, notFound } from "../errors.ts"
import type { ProviderConfig } from "../llm/types.ts"
import { buildPolicy, localAddresses } from "../net/firewall.ts"
import { Connections, createDispatcher, EgressBlocked, readCapped, safeFetch } from "../net/http.ts"
import type { Paths } from "../paths.ts"
import { hostDiskLow } from "../vm/vm.ts"
import { requireHostDisk } from "./disk.ts"
import { dispatcherFor } from "./egress.ts"
import {
  canonicalEmbeddingModelKey,
  estimateApiEmbeddingUsd,
  expectedEmbeddingDim,
  isPresetCached,
  presetCacheDir,
  presetFor,
  validateAndNormalizeVector,
  vectorToBlob,
  type LocalPresetSpec,
} from "./embedding-presets.ts"
import { chunkDocument, computeSearchHash, normalizeDocTs, SEARCH_HASH_PREFIX, stripWorkspaceLogEchoLines, tokenizeForIndexAsync } from "./search-text.ts"
import { capReached, recordUsage, spendBlocked, utcDay, type Cost } from "./usage.ts"

const MB = 1024 * 1024
const MAX_DOWNLOAD_FILE_BYTES = 1024 * MB
const MAX_API_RESPONSE_BYTES = 16 * MB
const QUERY_TIMEOUT_MS = 5_000
const PALETTE_TIMEOUT_MS = 2_500
const PALETTE_API_CALLS_PER_MIN = 20
const PALETTE_CACHE_PER_USER = 32
const PALETTE_CACHE_TOTAL = 256
const PALETTE_CACHE_TTL_MS = 5 * 60_000
const BACKFILL_API_TIMEOUT_MS = 30_000
const RETRY_DELAYS_MS = [15_000, 30_000, 60_000, 120_000]
const BREAKER_DELAYS_MS = [30_000, 60_000, 120_000, 300_000]
const SHUTDOWN_TIMEOUT_MS = 2_000
const WORKER_FILE = fileURLToPath(new URL("./embedding-worker.ts", import.meta.url))

export type EmbeddingQueryResult = {
  vector: Float32Array
  cost: Cost
}

export type PaletteEmbedding = { vector: Float32Array } | { failure: SearchDegradedReason }

export type ReindexJob = {
  mode: DataSourceReindexMode
  dataSourceId?: string
}

class EnvGateError extends Error {
  readonly code: string
  readonly retryAfterMs?: number
  constructor(code: string, message: string, retryAfterMs?: number) {
    super(message)
    this.code = code
    this.retryAfterMs = retryAfterMs
  }
}

class ApiClientError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

function freeDiskBytes(dir: string): number {
  const target = existsSync(dir) ? dir : dirname(dir)
  const stats = statfsSync(existsSync(target) ? target : "/")
  return stats.bavail * stats.bsize
}

function treeSizeBytes(dir: string): number {
  if (!existsSync(dir)) return 0
  let total = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    try {
      if (entry.isDirectory()) total += treeSizeBytes(full)
      else if (entry.isFile()) total += statSync(full).size
    } catch {
      continue
    }
  }
  return total
}

function scrubError(message: string): string {
  const clean = message.replace(/\0/g, "").replace(/\s+/g, " ").trim() || "Embedding failed."
  let buf = Buffer.from(clean)
  if (buf.length <= 256) return clean
  buf = buf.subarray(0, 256)
  while (buf.length && (buf[buf.length - 1]! & 0xc0) === 0x80) buf = buf.subarray(0, -1)
  if (buf.length && buf[buf.length - 1]! >= 0xc0) buf = buf.subarray(0, -1)
  return buf.toString("utf8").trim() || "Embedding failed."
}

function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined
  const seconds = Number(header.trim())
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(300_000, Math.max(1_000, seconds * 1_000))
  const dateMs = Date.parse(header)
  if (!Number.isNaN(dateMs)) return Math.min(300_000, Math.max(1_000, dateMs - Date.now()))
  return undefined
}

class PolicyAbortError extends Error {}
class PausedAbortError extends Error {}

function sweepTmpFiles(dir: string): void {
  if (!existsSync(dir)) return
  let entries
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) sweepTmpFiles(full)
    else if (entry.name.includes(".tmp")) {
      try {
        rmSync(full, { force: true })
      } catch {
        /* ignore */
      }
    }
  }
}

async function downloadFileVerified(url: string, destPath: string, expectedSha256: string, dispatcher: Agent, signal?: AbortSignal): Promise<void> {
  const response = await safeFetch(url, {
    dispatcher,
    method: "GET",
    headers: { "user-agent": "hortus-embeddings" },
    signal,
    redirects: { max: 5 },
    httpsOnly: true,
  })
  if (!response.ok) {
    await response.body?.cancel()
    throw new Error(`Model download answered HTTP ${response.status}.`)
  }
  mkdirSync(dirname(destPath), { recursive: true, mode: 0o700 })
  const tmpPath = `${destPath}.tmp-${randomBytes(8).toString("hex")}`
  const fd = openSync(tmpPath, "w", 0o600)
  const hash = createHash("sha256")
  let received = 0
  try {
    if (response.body) {
      const reader = response.body.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        received += value.length
        if (received > MAX_DOWNLOAD_FILE_BYTES) {
          await reader.cancel()
          throw new Error("Model file exceeded the 1 GB download limit.")
        }
        hash.update(value)
        writeSync(fd, value)
      }
    }
    const digest = hash.digest("hex")
    if (digest !== expectedSha256) throw new Error(`Checksum mismatch for ${destPath} (got ${digest.slice(0, 12)}, expected ${expectedSha256.slice(0, 12)}).`)
    fsyncSync(fd)
  } catch (error) {
    try {
      closeSync(fd)
    } catch {
      /* ignore */
    }
    rmSync(tmpPath, { force: true })
    throw error
  }
  closeSync(fd)
  renameSync(tmpPath, destPath)
}

function fileSha256(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256")
    const stream = createReadStream(path)
    stream.on("data", (chunk) => hash.update(chunk))
    stream.on("end", () => resolve(hash.digest("hex")))
    stream.on("error", reject)
  })
}

export async function prefetchLocalPreset(
  paths: Paths,
  config: Config,
  opts: { dispatcher?: Agent; signal?: AbortSignal; onProgress?: (line: string) => void } = {},
): Promise<{ preset: LocalPresetSpec; dir: string; downloaded: number }> {
  const emb = config.data_source_search.embedding
  if (emb.mode !== "local") {
    throw new ApiError(
      409,
      "not_local_mode",
      `Local model prefetch only applies when data_source_search.embedding.mode is "local" (current mode: "${emb.mode}").`,
    )
  }
  const preset = presetFor(emb)
  if (!preset) throw invalid(`Unknown local embedding model "${emb.model}".`)
  const dir = presetCacheDir(paths.embeddingModels, preset)

  const missing: LocalPresetSpec["files"][number][] = []
  for (const file of preset.files) {
    const dest = join(dir, file.path)
    let ok = false
    if (existsSync(dest)) {
      try {
        if (statSync(dest).size === file.bytes && (await fileSha256(dest)) === file.sha256) ok = true
      } catch {
        ok = false
      }
    }
    if (!ok) missing.push(file)
  }
  if (!missing.length) return { preset, dir, downloaded: 0 }

  mkdirSync(paths.embeddingModels, { recursive: true, mode: 0o700 })
  const needed = config.workspaces.min_free_disk_mb * MB + Math.max(512 * MB, preset.totalBytes)
  if (freeDiskBytes(paths.embeddingModels) < needed) {
    throw new ApiError(507, "host_disk_low", "Not enough free disk space to download the local embedding model.")
  }

  let ownDispatcher: Agent | null = null
  const dispatcher =
    opts.dispatcher ??
    (ownDispatcher = createDispatcher({
      policy: () => buildPolicy(config.network, localAddresses(), { allow: "none" }, config.web.base_domain),
      connections: new Connections(),
    }))

  let downloaded = 0
  try {
    for (const file of missing) {
      const dest = join(dir, file.path)
      const url = `https://huggingface.co/${preset.repo}/resolve/${preset.revision}/${file.path}`
      opts.onProgress?.(`Downloading ${file.path} (${Math.max(1, Math.round(file.bytes / MB))} MB)...`)
      await downloadFileVerified(url, dest, file.sha256, dispatcher, opts.signal)
      downloaded++
    }
    return { preset, dir, downloaded }
  } finally {
    if (ownDispatcher) void ownDispatcher.close().catch(() => {})
  }
}

type WorkerPriority = "query" | "palette" | "backfill"

type WorkerPending = {
  id: number
  texts: string[]
  resolve: (vectors: Float32Array[]) => void
  reject: (error: Error) => void
  timer?: NodeJS.Timeout
  aborted?: boolean
}

export class EmbeddingService {
  private readonly ctx: Ctx
  private worker: Worker | null = null
  private workerPreset: string | null = null
  private idleTimer: NodeJS.Timeout | null = null
  private nextReqId = 1
  private activeReq: WorkerPending | null = null
  private readonly workerQueues: Record<WorkerPriority, WorkerPending[]> = { query: [], palette: [], backfill: [] }
  private readonly paletteVectors = new Map<string, { userId: string; vector: Float32Array; expires: number }>()
  private readonly paletteApiCalls = new RateLimiterMemory({ points: PALETTE_API_CALLS_PER_MIN, duration: 60 })
  private readonly activeApiAborts = new Set<AbortController>()
  private downloadPromise: Promise<void> | null = null
  private downloadAbort: AbortController | null = null
  private readonly jobs: ReindexJob[] = []
  private loopRunning = false
  private rewake = false
  private resetGen = 0
  private started = false
  private stopped = false
  private wakeTimer: NodeJS.Timeout | null = null
  private startupResetPending = false
  private startupHashResetPending = false
  private mismatchedDimBytes: number | null = null
  private consecutiveFailures = 0
  private breakerUntil = 0
  private degradedReason: string | null = null
  private statusNote: string | null = null
  private lastDay = utcDay()

  constructor(ctx: Ctx) {
    this.ctx = ctx
  }

  private get cfg(): DataSourceEmbeddingConfig {
    return this.ctx.config.data_source_search.embedding
  }

  modelKey(): string | null {
    return canonicalEmbeddingModelKey(this.cfg)
  }

  start(): void {
    if (this.started || this.stopped) return
    this.started = true
    sweepTmpFiles(this.ctx.paths.embeddingModels)
    const key = this.modelKey()
    if (key) {
      const stale = this.ctx.db.get<{ n: number }>(
        "SELECT 1 AS n FROM data_source_chunks WHERE embedding_model IS NOT NULL AND embedding_model != ? LIMIT 1",
        key,
      )
      if (stale) this.startupResetPending = true
    }
    const staleHash = this.ctx.db.get<{ n: number }>(
      "SELECT 1 AS n FROM data_source_documents WHERE search_hash IS NOT NULL AND search_hash NOT LIKE ? LIMIT 1",
      `${SEARCH_HASH_PREFIX}%`,
    )
    if (staleHash) this.startupHashResetPending = true
    this.scheduleDrain(0)
  }

  wake(opts: { clearBreaker?: boolean; clearNote?: boolean } = {}): void {
    if (this.stopped) return
    if (opts.clearBreaker) {
      this.resetGen++
      this.consecutiveFailures = 0
      this.breakerUntil = 0
      this.setDegradedReason(null)
    }
    if (opts.clearNote) this.statusNote = null
    if (!this.started) return
    if (this.loopRunning) {
      this.rewake = true
      return
    }
    this.scheduleDrain(0)
  }

  private setDegradedReason(next: string | null): void {
    if (this.degradedReason === next) return
    this.degradedReason = next
    this.ctx.runtime.broadcast("changed", {})
  }

  abortApiRequests(reason: "policy_changed" | "paused" = "policy_changed"): void {
    const err = reason === "paused" ? new PausedAbortError("hortus is paused.") : new PolicyAbortError("Network policy changed.")
    for (const ctrl of [...this.activeApiAborts]) ctrl.abort(err)
  }

  hasActiveWorker(): boolean {
    return this.worker !== null
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.wakeTimer) {
      clearTimeout(this.wakeTimer)
      this.wakeTimer = null
    }
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    this.downloadAbort?.abort()
    this.abortApiRequests()
    this.rejectAllWorkerRequests(new Error("hortusd is shutting down."))
    await this.terminateWorker(SHUTDOWN_TIMEOUT_MS)
  }

  enqueueReindex(job: ReindexJob): void {
    const emb = this.cfg
    if (job.dataSourceId && !this.ctx.db.get("SELECT 1 FROM data_sources WHERE id = ?", job.dataSourceId)) {
      throw notFound("Data source")
    }
    if (job.mode === "purge_embeddings") {
      if (emb.mode !== "off") {
        throw conflict('Embeddings can only be purged when data_source_search.embedding.mode is "off".')
      }
    } else {
      if ((job.mode === "embeddings" || job.mode === "retry_failed") && emb.mode === "off") {
        throw conflict('Embedding reindex is not available while data_source_search.embedding.mode is "off".')
      }
      requireHostDisk(this.ctx)
    }
    const dup = this.jobs.some((j) => j.mode === job.mode && j.dataSourceId === job.dataSourceId)
    if (!dup) this.jobs.push(job)
    if (job.mode === "embeddings" || job.mode === "purge_embeddings") this.paletteVectors.clear()
    this.resetGen++
    this.consecutiveFailures = 0
    this.breakerUntil = 0
    this.degradedReason = null
    if (!this.started) this.started = true
    if (this.loopRunning) {
      this.rewake = true
      return
    }
    this.scheduleDrain(0)
  }

  async drainNow(): Promise<void> {
    if (this.stopped) return
    this.started = true
    await this.runLoop()
  }

  hasWordBacklog(): boolean {
    return !!this.ctx.db.get("SELECT 1 FROM data_source_documents WHERE search_hash IS NULL LIMIT 1")
  }

  hasMeaningBacklog(): boolean {
    return !!(
      this.ctx.db.get("SELECT 1 FROM data_source_documents WHERE chunks_dirty = 1 LIMIT 1") ||
      this.ctx.db.get("SELECT 1 FROM data_source_chunks WHERE embedding IS NULL AND embed_attempts < 5 LIMIT 1")
    )
  }

  runtimeState(): DataSourceSearchState {
    const emb = this.cfg
    const hasPendingJobs = this.jobs.length > 0 || this.startupResetPending || this.startupHashResetPending || this.mismatchedDimBytes !== null
    if (emb.mode === "off") {
      if (hasPendingJobs) return "backfilling"
      return this.hasWordBacklog() ? "backfilling" : "lexical_only"
    }
    if (this.degradedReason) return "degraded"
    if (emb.mode === "api" && !this.hasApiKeyAvailable()) return "degraded"
    if (emb.mode === "local" && !this.ctx.embed && !emb.auto_download && !this.isLocalCached()) return "degraded"
    if (hasPendingJobs || this.downloadPromise || this.hasWordBacklog() || this.hasMeaningBacklog()) return "backfilling"
    if (emb.mode === "local" && !this.ctx.embed && !this.worker) return "unloaded"
    return "ready"
  }

  status(): DataSourceSearchStatus {
    const emb = this.cfg
    const key = this.modelKey()
    const lexicalPendingDocs = this.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM data_source_documents WHERE search_hash IS NULL")!.n
    const chunkingPendingDocs =
      emb.mode === "off" ? 0 : this.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM data_source_documents WHERE chunks_dirty = 1")!.n
    const embeddedChunks = key
      ? this.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM data_source_chunks WHERE embedding IS NOT NULL AND embedding_model = ?", key)!.n
      : this.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM data_source_chunks WHERE embedding IS NOT NULL")!.n
    const pendingChunks = this.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM data_source_chunks WHERE embedding IS NULL AND embed_attempts < 5")!.n
    const failedChunks = this.ctx.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM data_source_chunks WHERE embedding IS NULL AND embed_attempts >= 5")!.n
    const cacheBytes = treeSizeBytes(this.ctx.paths.embeddingModels)
    const endpointHost = emb.mode === "api" && emb.endpoint ? (URL.parse(emb.endpoint)?.host ?? emb.endpoint) : null
    const externalApiTarget = emb.mode === "api" ? (endpointHost ?? emb.provider ?? "external API") : null

    const hasPendingJobs = this.jobs.length > 0 || this.startupResetPending || this.startupHashResetPending || this.mismatchedDimBytes !== null
    let state: DataSourceSearchState
    let reason: string | null = this.degradedReason
    if (emb.mode === "off") {
      state = lexicalPendingDocs > 0 || hasPendingJobs ? "backfilling" : "lexical_only"
      reason = null
    } else if (reason) {
      state = "degraded"
    } else if (emb.mode === "api" && !this.hasApiKeyAvailable()) {
      state = "degraded"
      reason = this.missingApiKeyMessage()
    } else if (emb.mode === "local" && !this.ctx.embed && !emb.auto_download && !this.isLocalCached()) {
      state = "degraded"
      reason = "Local embedding model is not downloaded and automatic downloads are turned off. Run hortus data-source prefetch on the server."
    } else if (hasPendingJobs || this.downloadPromise || lexicalPendingDocs > 0 || chunkingPendingDocs > 0 || pendingChunks > 0) {
      state = "backfilling"
      if (this.downloadPromise) reason = "Downloading local embedding model."
    } else if (emb.mode === "local" && !this.ctx.embed && !this.worker) {
      state = "unloaded"
    } else {
      state = "ready"
    }

    return {
      mode: emb.mode,
      model: emb.mode === "off" ? null : emb.model,
      provider: emb.mode === "api" ? emb.provider : null,
      endpointHost,
      state,
      reason,
      note: this.statusNote,
      lexicalPendingDocs,
      chunkingPendingDocs,
      embeddedChunks,
      pendingChunks,
      failedChunks,
      cacheBytes,
      externalApiTarget,
    }
  }

  private isLocalCached(): boolean {
    const preset = presetFor(this.cfg)
    return !!preset && isPresetCached(this.ctx.paths.embeddingModels, preset)
  }

  private missingApiKeyMessage(): string {
    const emb = this.cfg
    if (emb.endpoint) return `No API key is stored for "embedding:${emb.provider}". Run hortus provider set embedding:${emb.provider} on the server.`
    return `No API key is stored for "${emb.provider}" or "embedding:${emb.provider}". Run hortus provider set embedding:${emb.provider} on the server.`
  }

  private resolveApiKey(): { required: boolean; apiKey: string | null } {
    const emb = this.cfg
    if (emb.mode !== "api") return { required: false, apiKey: null }
    if (emb.endpoint !== null) {
      if (emb.provider === null) return { required: false, apiKey: null }
      const row = this.ctx.db.get<{ encrypted_config: Buffer }>("SELECT encrypted_config FROM llm_providers WHERE name = ?", `embedding:${emb.provider}`)
      const key = row ? openJson<ProviderConfig>(this.ctx.key, row.encrypted_config).apiKey?.trim() || null : null
      return { required: true, apiKey: key }
    }
    for (const candidate of [`embedding:${emb.provider}`, emb.provider!]) {
      const row = this.ctx.db.get<{ encrypted_config: Buffer }>("SELECT encrypted_config FROM llm_providers WHERE name = ?", candidate)
      if (!row) continue
      const key = openJson<ProviderConfig>(this.ctx.key, row.encrypted_config).apiKey?.trim()
      if (key) return { required: true, apiKey: key }
    }
    return { required: true, apiKey: null }
  }

  private hasApiKeyAvailable(): boolean {
    const { required, apiKey } = this.resolveApiKey()
    return !required || !!apiKey
  }

  private maybeStartLocalDownload(): boolean {
    if (this.stopped) return false
    const emb = this.cfg
    const preset = presetFor(emb)
    if (!preset) return false
    if (isPresetCached(this.ctx.paths.embeddingModels, preset)) return true
    if (!emb.auto_download) {
      this.setDegradedReason("Local embedding model is not downloaded and automatic downloads are turned off. Run hortus data-source prefetch on the server.")
      return false
    }
    if (this.breakerUntil > Date.now()) return false
    if (!this.downloadPromise) {
      this.degradedReason = null
      const abort = new AbortController()
      this.downloadAbort = abort
      this.downloadPromise = prefetchLocalPreset(this.ctx.paths, this.ctx.config, {
        dispatcher: dispatcherFor(this.ctx, { allow: "none" }),
        signal: abort.signal,
      })
        .then(() => {
          this.wake({ clearBreaker: true })
        })
        .catch((error: Error) => {
          if (!abort.signal.aborted) {
            this.consecutiveFailures++
            this.tripBreaker(this.consecutiveFailures - 1)
            this.setDegradedReason(scrubError(error.message))
            console.error(`hortusd: local embedding download failed: ${error.message}`)
          }
        })
        .finally(() => {
          this.downloadPromise = null
          this.downloadAbort = null
          this.ctx.runtime.broadcast("changed", {})
        })
      this.ctx.runtime.broadcast("changed", {})
    }
    return false
  }

  private workerBusy(): boolean {
    return !!this.activeReq || Object.values(this.workerQueues).some((queue) => queue.length > 0)
  }

  private resetIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    const mins = this.cfg.idle_unload_min
    if (!this.worker || mins <= 0) return
    if (this.workerBusy()) return
    this.idleTimer = setTimeout(() => {
      if (!this.workerBusy()) {
        void this.terminateWorker(SHUTDOWN_TIMEOUT_MS).then(() => this.ctx.runtime.broadcast("changed", {}))
      }
    }, mins * 60_000).unref()
  }

  private rejectAllWorkerRequests(error: Error): void {
    const all = [this.activeReq, ...Object.values(this.workerQueues).flatMap((queue) => queue.splice(0))]
    this.activeReq = null
    for (const req of all) {
      if (!req) continue
      if (req.timer) clearTimeout(req.timer)
      req.reject(error)
    }
  }

  private async terminateWorker(timeoutMs: number): Promise<void> {
    const w = this.worker
    this.worker = null
    this.workerPreset = null
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    if (this.workerBusy()) {
      this.rejectAllWorkerRequests(new Error("Embedding worker closed."))
    }
    if (!w) return
    await Promise.race([w.terminate().catch(() => {}), new Promise<void>((resolve) => setTimeout(resolve, timeoutMs).unref())])
  }

  private ensureWorker(preset: LocalPresetSpec): Worker {
    if (this.worker && this.workerPreset === preset.id) return this.worker
    if (this.worker) void this.terminateWorker(500)
    const worker = new Worker(WORKER_FILE, {
      workerData: { preset: preset.id, modelDir: presetCacheDir(this.ctx.paths.embeddingModels, preset) },
    })
    this.worker = worker
    this.workerPreset = preset.id
    worker.on("message", (msg: { id: number; ok: boolean; dims?: number; vectors?: ArrayBuffer[]; error?: string }) => {
      if (this.worker !== worker) return
      const current = this.activeReq
      if (!current || current.id !== msg.id) return
      this.activeReq = null
      if (current.timer) clearTimeout(current.timer)
      if (!current.aborted) {
        if (msg.ok && msg.vectors) {
          try {
            const expected = preset.dims
            const vecs = msg.vectors.map((buf) => validateAndNormalizeVector(new Float32Array(buf), expected))
            current.resolve(vecs)
          } catch (error) {
            current.reject(error instanceof Error ? error : new Error(String(error)))
          }
        } else {
          current.reject(new Error(msg.error || "Local embedding worker failed."))
        }
      }
      this.pumpWorkerQueue()
    })
    const onDown = (reason: string) => {
      if (this.worker !== worker) return
      this.worker = null
      this.workerPreset = null
      this.rejectAllWorkerRequests(new Error(reason))
    }
    worker.on("error", (err) => onDown(`Embedding worker error: ${err.message}`))
    worker.on("exit", (code) => {
      onDown(code !== 0 ? `Embedding worker exited with code ${code}.` : "Embedding worker closed.")
    })
    return worker
  }

  private pumpWorkerQueue(): void {
    if (this.activeReq || !this.worker) {
      this.resetIdleTimer()
      return
    }
    const { query, palette, backfill } = this.workerQueues
    const next = query.shift() ?? palette.shift() ?? backfill.shift()
    if (!next) {
      this.resetIdleTimer()
      return
    }
    if (next.aborted) {
      this.pumpWorkerQueue()
      return
    }
    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
    this.activeReq = next
    this.worker.postMessage({ id: next.id, texts: next.texts })
  }

  private runLocalWorker(preset: LocalPresetSpec, texts: string[], priority: WorkerPriority, timeoutMs: number, signal?: AbortSignal): Promise<Float32Array[]> {
    return new Promise((resolve, reject) => {
      if (this.stopped) return reject(new Error("hortusd is shutting down."))
      if (signal?.aborted) return reject(new Error("Embedding request was cancelled."))
      const worker = this.ensureWorker(preset)
      void worker
      const req: WorkerPending = {
        id: this.nextReqId++,
        texts,
        resolve,
        reject,
      }
      const cancel = (error: Error) => {
        if (req.aborted) return
        req.aborted = true
        if (req.timer) clearTimeout(req.timer)
        const q = this.workerQueues[priority]
        const idx = q.indexOf(req)
        if (idx >= 0) q.splice(idx, 1)
        req.reject(error)
      }
      req.timer = setTimeout(() => cancel(new Error("Embedding request timed out.")), timeoutMs).unref()
      if (signal) {
        const onAbort = () => cancel(new Error("Embedding request was cancelled."))
        signal.addEventListener("abort", onAbort, { once: true })
        const origResolve = req.resolve
        const origReject = req.reject
        req.resolve = (v) => {
          signal.removeEventListener("abort", onAbort)
          origResolve(v)
        }
        req.reject = (e) => {
          signal.removeEventListener("abort", onAbort)
          origReject(e)
        }
      }
      this.workerQueues[priority].push(req)
      this.pumpWorkerQueue()
    })
  }

  private async runApiEmbed(
    texts: string[],
    mode: "query" | "passage",
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{ vectors: Float32Array[]; tokens: number; usd: number }> {
    if (this.stopped) throw new Error("hortusd is shutting down.")
    const emb = this.cfg
    if (emb.mode !== "api" || !emb.model) throw new EnvGateError("mode_off", "API embedding is not configured.")
    const { required, apiKey } = this.resolveApiKey()
    if (required && !apiKey) throw new EnvGateError("missing_api_key", this.missingApiKeyMessage())

    const ctrl = new AbortController()
    this.activeApiAborts.add(ctrl)
    const signals = [ctrl.signal, AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]
    const combined = AbortSignal.any(signals)
    const dispatcher = dispatcherFor(this.ctx, emb.endpoint ? { allow: "global" } : { allow: "none" })

    try {
      const isGoogleBuiltin = emb.endpoint === null && emb.provider === "google"
      if (isGoogleBuiltin) {
        const taskType = mode === "query" ? "RETRIEVAL_QUERY" : "RETRIEVAL_DOCUMENT"
        const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(emb.model)}:batchEmbedContents`
        const body = JSON.stringify({
          requests: texts.map((text) => ({
            model: `models/${emb.model}`,
            content: { parts: [{ text }] },
            taskType,
            ...(emb.dimensions ? { outputDimensionality: emb.dimensions } : {}),
          })),
        })
        const res = await safeFetch(url, {
          dispatcher,
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": apiKey! },
          body,
          signal: combined,
          redirects: { max: 0 },
        })
        return await this.parseApiResponse(res, texts.length, "google", emb.model)
      }

      const url = emb.endpoint ?? "https://api.openai.com/v1/embeddings"
      const headers: Record<string, string> = { "content-type": "application/json" }
      if (apiKey) headers.authorization = `Bearer ${apiKey}`
      const payload: Record<string, unknown> = {
        model: emb.model,
        input: texts,
        ...(emb.dimensions ? { dimensions: emb.dimensions } : {}),
      }
      const res = await safeFetch(url, {
        dispatcher,
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: combined,
        redirects: { max: 0 },
      })
      return await this.parseApiResponse(res, texts.length, "openai", emb.model)
    } catch (error) {
      if (ctrl.signal.aborted) {
        if (ctrl.signal.reason instanceof PolicyAbortError) throw new EnvGateError("policy_changed", "Network policy changed.")
        if (ctrl.signal.reason instanceof PausedAbortError) throw new EnvGateError("paused", "hortus is paused; embedding indexing is waiting.")
      }
      if (error instanceof EgressBlocked) throw new EnvGateError("egress_blocked", error.message)
      throw error
    } finally {
      this.activeApiAborts.delete(ctrl)
    }
  }

  private async parseApiResponse(
    res: Awaited<ReturnType<typeof safeFetch>>,
    expectedCount: number,
    format: "openai" | "google",
    model: string,
  ): Promise<{ vectors: Float32Array[]; tokens: number; usd: number }> {
    const { data, truncated } = await readCapped(res, MAX_API_RESPONSE_BYTES)
    if (res.status === 401 || res.status === 403) {
      throw new EnvGateError("auth_failed", `Embedding provider refused credentials (HTTP ${res.status}).`)
    }
    if (res.status === 429) {
      throw new EnvGateError("rate_limited", "Embedding provider is rate-limiting requests (HTTP 429).", parseRetryAfterMs(res.headers.get("retry-after")))
    }
    if (res.status === 400 || res.status === 413 || res.status === 422) {
      throw new ApiClientError(res.status, `Embedding provider rejected the input (HTTP ${res.status}).`)
    }
    if (!res.ok) throw new Error(`Embedding provider answered HTTP ${res.status}.`)
    if (truncated) throw new Error("Embedding response exceeded the 16 MB size cap.")

    let rawParsed: unknown
    try {
      rawParsed = JSON.parse(data.toString("utf8"))
    } catch {
      throw new Error("Embedding provider returned invalid JSON.")
    }
    if (!rawParsed || typeof rawParsed !== "object" || Array.isArray(rawParsed)) {
      throw new Error("Embedding provider returned invalid JSON.")
    }
    const parsed = rawParsed as Record<string, unknown>
    const expectedDim = expectedEmbeddingDim(this.cfg)

    if (format === "google") {
      const embeddings = Array.isArray(parsed.embeddings) ? (parsed.embeddings as unknown[]) : null
      if (!embeddings || embeddings.length !== expectedCount) throw new Error("Embedding response returned an unexpected number of vectors.")
      const vectors = embeddings.map((item) => {
        if (!item || typeof item !== "object" || !Array.isArray((item as { values?: unknown }).values)) {
          throw new Error("Embedding response vector was missing values.")
        }
        return validateAndNormalizeVector((item as { values: number[] }).values, expectedDim)
      })
      const usageMeta = parsed.usageMetadata as { totalTokenCount?: unknown; promptTokenCount?: unknown } | undefined
      const tokens =
        typeof usageMeta?.totalTokenCount === "number" && Number.isFinite(usageMeta.totalTokenCount) && usageMeta.totalTokenCount > 0
          ? usageMeta.totalTokenCount
          : typeof usageMeta?.promptTokenCount === "number" && Number.isFinite(usageMeta.promptTokenCount) && usageMeta.promptTokenCount > 0
            ? usageMeta.promptTokenCount
            : 0
      return { vectors, tokens, usd: estimateApiEmbeddingUsd(model, tokens) }
    }

    const items = Array.isArray(parsed.data) ? (parsed.data as unknown[]) : null
    if (!items || items.length !== expectedCount) throw new Error("Embedding response returned an unexpected number of vectors.")
    const ordered = [...items].sort(
      (a, b) =>
        Number((a && typeof a === "object" ? (a as { index?: unknown }).index : 0) ?? 0) -
        Number((b && typeof b === "object" ? (b as { index?: unknown }).index : 0) ?? 0),
    )
    const vectors = ordered.map((item) => {
      if (!item || typeof item !== "object" || !Array.isArray((item as { embedding?: unknown }).embedding)) {
        throw new Error("Embedding response vector was missing.")
      }
      return validateAndNormalizeVector((item as { embedding: number[] }).embedding, expectedDim)
    })
    const usage = parsed.usage as { total_tokens?: unknown; prompt_tokens?: unknown } | undefined
    const tokens =
      typeof usage?.total_tokens === "number" && Number.isFinite(usage.total_tokens) && usage.total_tokens > 0
        ? usage.total_tokens
        : typeof usage?.prompt_tokens === "number" && Number.isFinite(usage.prompt_tokens) && usage.prompt_tokens > 0
          ? usage.prompt_tokens
          : 0
    return { vectors, tokens, usd: estimateApiEmbeddingUsd(model, tokens) }
  }

  async embedQuery(
    query: string,
    opts: { session: Pick<SessionRow, "id" | "workspace_id" | "usage_usd" | "budget_usd">; subagentRunId?: string; signal?: AbortSignal },
  ): Promise<EmbeddingQueryResult | null> {
    if (this.stopped) return null
    const emb = this.cfg
    if (emb.mode === "off") return null
    const trimmed = query.trim()
    if (!trimmed) return null

    if (this.ctx.embed) {
      if (emb.mode === "api" && capReached(this.ctx, opts.session)) return null
      const expectedDim = expectedEmbeddingDim(emb)
      const formatted = emb.mode === "local" ? (presetFor(emb)?.formatQuery(trimmed) ?? trimmed) : trimmed
      try {
        const res = await this.ctx.embed({ texts: [formatted], mode: "query", signal: opts.signal })
        if (this.stopped || !res.vectors.length) return null
        const vector = validateAndNormalizeVector(res.vectors[0]!, expectedDim)
        const tokens = res.tokens ?? 0
        const usd = res.usd ?? 0
        const cost: Cost = { tokensIn: tokens, tokensOut: 0, usd }
        if (emb.mode === "api") this.chargeQueryCost(opts.session, opts.subagentRunId, cost)
        return { vector, cost }
      } catch (error) {
        if (opts.signal?.aborted) throw error
        return null
      }
    }

    if (emb.mode === "local") {
      const preset = presetFor(emb)
      if (!preset) return null
      if (!this.maybeStartLocalDownload()) return null
      try {
        const [vector] = await this.runLocalWorker(preset, [preset.formatQuery(trimmed)], "query", QUERY_TIMEOUT_MS, opts.signal)
        return !this.stopped && vector ? { vector, cost: { tokensIn: 0, tokensOut: 0, usd: 0 } } : null
      } catch (error) {
        if (opts.signal?.aborted) throw error
        return null
      }
    }

    if (capReached(this.ctx, opts.session)) return null
    if (!this.hasApiKeyAvailable()) return null
    try {
      const res = await this.runApiEmbed([trimmed], "query", QUERY_TIMEOUT_MS, opts.signal)
      if (this.stopped) return null
      const cost: Cost = { tokensIn: res.tokens, tokensOut: 0, usd: res.usd }
      this.chargeQueryCost(opts.session, opts.subagentRunId, cost)
      return { vector: res.vectors[0]!, cost }
    } catch (error) {
      if (opts.signal?.aborted) throw error
      return null
    }
  }

  async embedPaletteQuery(text: string, userId: string, signal: AbortSignal): Promise<PaletteEmbedding> {
    const emb = this.cfg
    const modelKey = this.modelKey()
    if (this.stopped || emb.mode === "off" || !modelKey) return { failure: "unavailable" }
    const cacheKey = JSON.stringify([userId, modelKey, text])
    const cached = this.paletteVectors.get(cacheKey)
    this.paletteVectors.delete(cacheKey)
    if (cached && cached.expires > Date.now()) {
      this.paletteVectors.set(cacheKey, cached)
      return { vector: cached.vector }
    }

    const preset = emb.mode === "local" ? presetFor(emb) : null
    if (emb.mode === "api") {
      const gate = this.paletteGate()
      if (gate) return { failure: gate }
      try {
        await this.paletteApiCalls.consume(userId)
      } catch {
        return { failure: "rate_limited" }
      }
    } else if (!preset) {
      return { failure: "unavailable" }
    } else if (!this.ctx.embed && !this.maybeStartLocalDownload()) {
      return { failure: this.downloadPromise ? "downloading_model" : "unavailable" }
    }

    const timeout = AbortSignal.timeout(PALETTE_TIMEOUT_MS)
    const either = AbortSignal.any([signal, timeout])
    try {
      const vector = await this.runPaletteEmbed(preset, text, either)
      if (this.stopped) return { failure: "unavailable" }
      this.rememberPaletteVector(cacheKey, userId, vector)
      return { vector }
    } catch (error) {
      if (signal.aborted) throw signal.reason
      if (timeout.aborted) return { failure: "timeout" }
      if (error instanceof EnvGateError && (error.code === "paused" || error.code === "rate_limited")) return { failure: error.code }
      return { failure: "unavailable" }
    }
  }

  private async runPaletteEmbed(preset: LocalPresetSpec | null, text: string, signal: AbortSignal): Promise<Float32Array> {
    const input = preset ? preset.formatQuery(text) : text
    if (preset && !this.ctx.embed) return (await this.runLocalWorker(preset, [input], "palette", PALETTE_TIMEOUT_MS, signal))[0]!
    const embed = this.ctx.embed
      ? this.ctx.embed({ texts: [input], mode: "query", signal }).then(({ vectors, tokens = 0, usd = 0 }) => ({
          vectors: vectors.map((vector) => validateAndNormalizeVector(vector, expectedEmbeddingDim(this.cfg))),
          tokens,
          usd,
        }))
      : this.runApiEmbed([input], "query", PALETTE_TIMEOUT_MS, signal)
    const charged = embed.then(({ vectors, tokens, usd }) => {
      if (!preset && (tokens > 0 || usd > 0)) recordUsage(this.ctx, null, tokens, usd)
      if (!vectors[0]) throw new Error("The embedding response had no vector.")
      return vectors[0]
    })
    charged.catch(() => {})
    const aborted = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))
    return Promise.race([charged, aborted])
  }

  private rememberPaletteVector(cacheKey: string, userId: string, vector: Float32Array): void {
    const now = Date.now()
    for (const [key, entry] of this.paletteVectors) if (entry.expires <= now) this.paletteVectors.delete(key)
    const mine = [...this.paletteVectors].filter(([, entry]) => entry.userId === userId)
    if (mine.length >= PALETTE_CACHE_PER_USER) this.paletteVectors.delete(mine[0]![0])
    if (this.paletteVectors.size >= PALETTE_CACHE_TOTAL) this.paletteVectors.delete(this.paletteVectors.keys().next().value!)
    this.paletteVectors.set(cacheKey, { userId, vector, expires: now + PALETTE_CACHE_TTL_MS })
  }

  forgetPaletteQueries(userId: string): void {
    for (const [key, entry] of this.paletteVectors) if (entry.userId === userId) this.paletteVectors.delete(key)
  }

  paletteGate(): SearchDegradedReason | null {
    const emb = this.cfg
    if (emb.mode === "off") return null
    if (emb.mode === "api") {
      const blocked = spendBlocked(this.ctx, null)
      if (blocked) return blocked === "paused" ? "paused" : "budget_cap"
      if (this.breakerUntil > Date.now() || (!this.ctx.embed && !this.hasApiKeyAvailable())) return "unavailable"
      return null
    }
    if (this.downloadPromise) return "downloading_model"
    return this.degradedReason || (!this.ctx.embed && !emb.auto_download && !this.isLocalCached()) ? "unavailable" : null
  }

  private chargeQueryCost(session: Pick<SessionRow, "id" | "workspace_id">, subagentRunId: string | undefined, cost: Cost): void {
    if (cost.tokensIn <= 0 && cost.usd <= 0) return
    this.ctx.db.tx(() => {
      recordUsage(this.ctx, session.workspace_id, cost.tokensIn + cost.tokensOut, cost.usd)
      if (cost.usd > 0) {
        this.ctx.db.run("UPDATE sessions SET usage_usd = usage_usd + ? WHERE id = ?", cost.usd, session.id)
        if (subagentRunId) this.ctx.db.run("UPDATE subagent_runs SET usage_usd = usage_usd + ? WHERE id = ?", cost.usd, subagentRunId)
      }
    })
  }

  private scheduleDrain(delayMs: number): void {
    if (this.stopped) return
    if (this.wakeTimer) {
      clearTimeout(this.wakeTimer)
      this.wakeTimer = null
    }
    this.wakeTimer = setTimeout(
      () => {
        this.wakeTimer = null
        void this.runLoop()
      },
      Math.max(0, delayMs),
    ).unref()
  }

  private async runLoop(): Promise<void> {
    if (this.loopRunning || this.stopped) return
    this.loopRunning = true
    try {
      while (!this.stopped) {
        this.rewake = false
        const today = utcDay()
        if (today !== this.lastDay) {
          this.lastDay = today
          this.resetGen++
          this.consecutiveFailures = 0
          this.breakerUntil = 0
          this.degradedReason = null
        }

        if (this.startupResetPending) {
          const changed = this.runModelSwitchBatch()
          if (changed > 0) {
            await new Promise<void>((r) => setImmediate(r))
            continue
          }
          this.startupResetPending = false
        }

        if (this.startupHashResetPending) {
          const changed = this.runStaleHashResetBatch()
          if (changed > 0) {
            await new Promise<void>((r) => setImmediate(r))
            continue
          }
          this.startupHashResetPending = false
        }

        if (this.mismatchedDimBytes !== null) {
          const changed = this.runMismatchedDimResetBatch(this.mismatchedDimBytes)
          if (changed > 0) {
            await new Promise<void>((r) => setImmediate(r))
            continue
          }
          this.mismatchedDimBytes = null
        }

        if (this.jobs.length > 0) {
          const job = this.jobs[0]!
          const more = await this.runReindexJobStep(job)
          if (!more) this.jobs.shift()
          await new Promise<void>((r) => setImmediate(r))
          continue
        }

        const didLexical = await this.runLexicalBackfillStep()
        if (didLexical) {
          await new Promise<void>((r) => setImmediate(r))
          continue
        }

        if (this.cfg.mode === "off") break

        const didChunking = this.runChunkingBackfillStep()
        if (didChunking) {
          await new Promise<void>((r) => setImmediate(r))
          continue
        }

        const outcome = await this.runEmbeddingBatchStep()
        if (outcome === "worked") {
          await new Promise<void>((r) => setImmediate(r))
          continue
        }
        if (typeof outcome === "number") {
          this.scheduleDrain(outcome)
        }
        break
      }
    } catch (error) {
      if (!this.stopped) console.error("hortusd: search index worker error", error)
    } finally {
      this.loopRunning = false
      if (this.rewake && !this.stopped) {
        this.rewake = false
        this.scheduleDrain(0)
      }
    }
  }

  private runModelSwitchBatch(): number {
    const key = this.modelKey()
    if (!key) return 0
    return this.ctx.db.tx(
      () =>
        this.ctx.db.run(
          `UPDATE data_source_chunks
           SET embedding = NULL, embedding_model = NULL, embed_attempts = 0, retry_after = NULL, embed_error = NULL
           WHERE id IN (
             SELECT id FROM data_source_chunks WHERE embedding_model IS NOT NULL AND embedding_model != ? LIMIT 500
           )`,
          key,
        ).changes,
    )
  }

  private runStaleHashResetBatch(): number {
    const setChunks = this.cfg.mode !== "off" ? ", chunks_dirty = 1" : ""
    return this.ctx.db.tx(
      () =>
        this.ctx.db.run(
          `UPDATE data_source_documents SET search_hash = NULL${setChunks}
           WHERE id IN (
             SELECT id FROM data_source_documents WHERE search_hash IS NOT NULL AND search_hash NOT LIKE ? LIMIT 500
           )`,
          `${SEARCH_HASH_PREFIX}%`,
        ).changes,
    )
  }

  private async runReindexJobStep(job: ReindexJob): Promise<boolean> {
    const dsFilter = job.dataSourceId ? "data_source_id = ?" : "1=1"
    const dsArgs = job.dataSourceId ? [job.dataSourceId] : []

    if (job.mode === "lexical") {
      const setChunks = this.cfg.mode !== "off" ? ", chunks_dirty = 1" : ""
      const changed = this.ctx.db.tx(
        () =>
          this.ctx.db.run(
            `UPDATE data_source_documents SET search_hash = NULL${setChunks}
             WHERE id IN (
               SELECT id FROM data_source_documents WHERE ${dsFilter} AND (search_hash IS NOT NULL${this.cfg.mode !== "off" ? " OR chunks_dirty = 0" : ""}) LIMIT 500
             )`,
            ...dsArgs,
          ).changes,
      )
      return changed > 0
    }

    if (job.mode === "embeddings") {
      const changed = this.ctx.db.tx(
        () =>
          this.ctx.db.run(
            `UPDATE data_source_chunks
             SET embedding = NULL, embedding_model = NULL, embed_attempts = 0, retry_after = NULL, embed_error = NULL
             WHERE id IN (
               SELECT id FROM data_source_chunks
               WHERE ${dsFilter} AND (embedding IS NOT NULL OR embedding_model IS NOT NULL OR embed_attempts > 0 OR retry_after IS NOT NULL OR embed_error IS NOT NULL)
               LIMIT 500
             )`,
            ...dsArgs,
          ).changes,
      )
      return changed > 0
    }

    if (job.mode === "retry_failed") {
      const changed = this.ctx.db.tx(
        () =>
          this.ctx.db.run(
            `UPDATE data_source_chunks
             SET embedding_model = NULL, embed_attempts = 0, retry_after = NULL, embed_error = NULL
             WHERE id IN (
               SELECT id FROM data_source_chunks WHERE ${dsFilter} AND embedding IS NULL AND embed_attempts >= 5 LIMIT 500
             )`,
            ...dsArgs,
          ).changes,
      )
      return changed > 0
    }

    if (!job.dataSourceId && existsSync(this.ctx.paths.embeddingModels)) {
      for (const entry of readdirSync(this.ctx.paths.embeddingModels)) {
        rmSync(join(this.ctx.paths.embeddingModels, entry), { recursive: true, force: true })
      }
    }

    const batchDocIds = this.ctx.db
      .all<{ doc_rowid: number }>(`SELECT DISTINCT doc_rowid FROM data_source_chunks WHERE ${dsFilter} LIMIT 500`, ...dsArgs)
      .map((r) => r.doc_rowid)

    if (batchDocIds.length > 0) {
      const placeholders = batchDocIds.map(() => "?").join(", ")
      this.ctx.db.tx(() => {
        this.ctx.db.run(`UPDATE data_source_documents SET chunks_dirty = 1 WHERE id IN (${placeholders})`, ...batchDocIds)
        this.ctx.db.run(`DELETE FROM data_source_chunks WHERE doc_rowid IN (${placeholders})`, ...batchDocIds)
      })
      return true
    }

    const remainingClean = this.ctx.db.tx(
      () =>
        this.ctx.db.run(
          `UPDATE data_source_documents SET chunks_dirty = 1 WHERE id IN (SELECT id FROM data_source_documents WHERE ${dsFilter} AND chunks_dirty = 0 LIMIT 500)`,
          ...dsArgs,
        ).changes,
    )
    if (remainingClean > 0) return true

    this.reclaimAfterPurge()
    return false
  }

  private reclaimAfterPurge(): void {
    const raw = this.ctx.db.raw
    const autoVacuum = raw.pragma("auto_vacuum", { simple: true }) as number
    if (autoVacuum === 2) {
      raw.pragma("incremental_vacuum")
      this.statusNote = null
    } else if (autoVacuum === 0) {
      const pageCount = raw.pragma("page_count", { simple: true }) as number
      const freelistCount = raw.pragma("freelist_count", { simple: true }) as number
      const pageSize = raw.pragma("page_size", { simple: true }) as number
      const liveBytes = Math.max(0, pageCount - freelistCount) * pageSize
      const requiredBytes = liveBytes * 2.2 + 64 * MB
      const dbPath = this.ctx.paths.db
      const canVacuum = dbPath === ":memory:" || freeDiskBytes(dirname(dbPath)) > requiredBytes
      if (!canVacuum) {
        this.statusNote = "Stored embeddings were removed. Space inside the database file will be reclaimed later when more disk space is available."
      } else {
        try {
          raw.pragma("auto_vacuum = INCREMENTAL")
          raw.exec("VACUUM")
          this.statusNote = null
        } catch (error) {
          console.warn("hortusd: legacy VACUUM after purge_embeddings failed", error)
          this.statusNote = "Stored embeddings were removed, but database compaction did not complete. Space will be reclaimed when it succeeds later."
        }
      }
    }
    try {
      raw.pragma("wal_checkpoint(TRUNCATE)")
    } catch {
      /* non-fatal */
    }
    this.ctx.runtime.broadcast("changed", {})
  }

  private async runLexicalBackfillStep(): Promise<boolean> {
    const rows = this.ctx.db.all<{ id: number; data_source_id: string; kind: string; title: string; author: string; ts: string; body: string }>(
      `SELECT d.id, d.data_source_id, s.kind, d.title, d.author, d.ts, d.body
       FROM data_source_documents d
       JOIN data_sources s ON s.id = d.data_source_id
       WHERE d.search_hash IS NULL
       ORDER BY d.id DESC
       LIMIT 20`,
    )
    if (!rows.length) return false

    const prepared: { id: number; hash: string; titleTok: string; authorTok: string; bodyTok: string }[] = []
    for (const row of rows) {
      if (this.stopped) return false
      const hash = computeSearchHash(row.title, row.author, row.body)
      const bodyText = row.kind === "workspace_logs" ? stripWorkspaceLogEchoLines(row.body) : row.body
      const [titleTok, authorTok, bodyTok] = await Promise.all([
        tokenizeForIndexAsync(row.title),
        tokenizeForIndexAsync(row.author),
        tokenizeForIndexAsync(bodyText),
      ])
      prepared.push({ id: row.id, hash, titleTok, authorTok, bodyTok })
    }

    if (this.stopped) return false
    this.ctx.db.tx(() => {
      for (const item of prepared) {
        const live = this.ctx.db.get<{ title: string; author: string; ts: string; body: string; search_hash: string | null }>(
          "SELECT title, author, ts, body, search_hash FROM data_source_documents WHERE id = ?",
          item.id,
        )
        if (!live || live.search_hash !== null) continue
        if (computeSearchHash(live.title, live.author, live.body) !== item.hash) continue
        const normalizedTs = live.ts ? normalizeDocTs(live.ts, "lenient") || live.ts : ""
        this.ctx.db.run(
          "INSERT OR REPLACE INTO data_source_terms_fts(rowid, title, author, body) VALUES (?, ?, ?, ?)",
          item.id,
          item.titleTok,
          item.authorTok,
          item.bodyTok,
        )
        this.ctx.db.run("UPDATE data_source_documents SET search_hash = ?, ts = ? WHERE id = ?", item.hash, normalizedTs, item.id)
      }
    })
    return true
  }

  private runChunkingBackfillStep(): boolean {
    const modelKey = this.modelKey()
    if (!modelKey) return false
    const rows = this.ctx.db.all<{ id: number; data_source_id: string; kind: string; title: string; author: string; body: string }>(
      `SELECT d.id, d.data_source_id, s.kind, d.title, d.author, d.body
       FROM data_source_documents d
       JOIN data_sources s ON s.id = d.data_source_id
       WHERE d.chunks_dirty = 1
       ORDER BY d.id DESC
       LIMIT 50`,
    )
    if (!rows.length) return false

    const prepared = rows.map((row) => ({
      row,
      hash: computeSearchHash(row.title, row.author, row.body),
      chunks: chunkDocument(row.title, row.body, { isWorkspaceLogs: row.kind === "workspace_logs" }),
    }))

    this.ctx.db.tx(() => {
      for (const { row, hash, chunks } of prepared) {
        const live = this.ctx.db.get<{ title: string; author: string; body: string; chunks_dirty: number }>(
          "SELECT title, author, body, chunks_dirty FROM data_source_documents WHERE id = ?",
          row.id,
        )
        if (!live || live.chunks_dirty !== 1) continue
        if (computeSearchHash(live.title, live.author, live.body) !== hash) continue
        writeDocChunksInTx(this.ctx, row.id, row.data_source_id, modelKey, chunks)
        this.ctx.db.run("UPDATE data_source_documents SET chunks_dirty = 0 WHERE id = ?", row.id)
      }
    })
    return true
  }

  private async runEmbeddingBatchStep(): Promise<"worked" | "idle" | number> {
    const emb = this.cfg
    const modelKey = this.modelKey()
    if (!modelKey || emb.mode === "off") return "idle"

    const nowMs = Date.now()
    if (this.breakerUntil > nowMs) return this.breakerUntil - nowMs

    const nowStr = new Date(nowMs).toISOString()
    const batchLimit = emb.mode === "api" ? 32 : (presetFor(emb)?.batchSize ?? 4)

    type PendingChunkRow = {
      id: number
      doc_rowid: number
      data_source_id: string
      char_start: number
      char_end: number
      content_sha256: string
      embed_attempts: number
      kind: string
      title: string
      body: string
    }

    let pending = this.ctx.db.all<PendingChunkRow>(
      `SELECT c.id, c.doc_rowid, c.data_source_id, c.char_start, c.char_end, c.content_sha256, c.embed_attempts,
              s.kind, d.title, d.body
       FROM data_source_chunks c
       JOIN data_source_documents d ON d.id = c.doc_rowid
       JOIN data_sources s ON s.id = c.data_source_id
       WHERE c.embedding IS NULL AND c.embed_attempts < 5 AND c.retry_after IS NULL
       ORDER BY c.id DESC
       LIMIT ?`,
      batchLimit,
    )
    if (!pending.length) {
      pending = this.ctx.db.all<PendingChunkRow>(
        `SELECT c.id, c.doc_rowid, c.data_source_id, c.char_start, c.char_end, c.content_sha256, c.embed_attempts,
                s.kind, d.title, d.body
         FROM data_source_chunks c
         JOIN data_source_documents d ON d.id = c.doc_rowid
         JOIN data_sources s ON s.id = c.data_source_id
         WHERE c.embedding IS NULL AND c.embed_attempts < 5 AND c.retry_after IS NOT NULL AND c.retry_after <= ?
         ORDER BY c.retry_after ASC, c.id DESC
         LIMIT ?`,
        nowStr,
        batchLimit,
      )
    }
    if (!pending.length) {
      const nextRetry = this.ctx.db.get<{ retry_after: string }>(
        "SELECT retry_after FROM data_source_chunks WHERE embedding IS NULL AND embed_attempts < 5 AND retry_after IS NOT NULL ORDER BY retry_after ASC LIMIT 1",
      )
      if (!nextRetry) {
        this.setDegradedReason(null)
        return "idle"
      }
      const waitMs = Math.max(500, Date.parse(nextRetry.retry_after) - Date.now())
      return Math.min(waitMs, 60_000)
    }

    if (hostDiskLow(this.ctx)) {
      this.setDegradedReason("Server is low on disk space; pausing embedding indexing.")
      return 30_000
    }
    if (emb.mode === "api") {
      const blocked = spendBlocked(this.ctx, null)
      if (blocked === "paused") {
        this.setDegradedReason("hortus is paused; embedding indexing is waiting.")
        return 30_000
      }
      if (blocked === "global_daily_usd") {
        this.setDegradedReason("Today's global spending limit was reached; embedding indexing resumes at 00:00 UTC.")
        return 60_000
      }
      if (!this.ctx.embed && !this.hasApiKeyAvailable()) {
        this.setDegradedReason(this.missingApiKeyMessage())
        return 60_000
      }
    } else if (emb.mode === "local" && !this.ctx.embed) {
      if (!this.maybeStartLocalDownload()) {
        if (this.breakerUntil > Date.now()) return this.breakerUntil - Date.now()
        return this.downloadPromise ? 2_000 : 60_000
      }
    }

    const reused = new Map<number, Buffer>()
    const groups = new Map<string, { dataSourceId: string; sha: string; text: string; rows: PendingChunkRow[] }>()
    const preset = presetFor(emb)

    for (const row of pending) {
      const existing = this.ctx.db.get<{ embedding: Buffer }>(
        "SELECT embedding FROM data_source_chunks WHERE data_source_id = ? AND content_sha256 = ? AND embedding_model = ? AND embedding IS NOT NULL LIMIT 1",
        row.data_source_id,
        row.content_sha256,
        modelKey,
      )
      if (existing) {
        reused.set(row.id, existing.embedding)
        continue
      }
      const key = `${row.data_source_id}\0${row.content_sha256}`
      const found = groups.get(key)
      if (found) {
        found.rows.push(row)
        continue
      }
      const rawSlice = row.body.slice(row.char_start, row.char_end)
      const cleaned = (row.kind === "workspace_logs" ? stripWorkspaceLogEchoLines(rawSlice) : rawSlice).trim()
      const text = emb.mode === "local" && preset ? preset.formatPassage(row.title, cleaned) : row.title.trim() ? `${row.title.trim()}\n${cleaned}` : cleaned
      groups.set(key, { dataSourceId: row.data_source_id, sha: row.content_sha256, text, rows: [row] })
    }

    if (reused.size > 0) {
      this.ctx.db.tx(() => {
        for (const [id, blob] of reused) {
          const row = pending.find((r) => r.id === id)!
          this.ctx.db.run(
            `UPDATE data_source_chunks
             SET embedding = ?, embedding_model = ?, embed_attempts = 0, retry_after = NULL, embed_error = NULL
             WHERE id = ? AND content_sha256 = ? AND embedding IS NULL`,
            blob,
            modelKey,
            id,
            row.content_sha256,
          )
        }
      })
    }

    const work = [...groups.values()]
    if (!work.length) return "worked"

    const ok = await this.embedWorkItems(work, modelKey, false)
    if (ok === "rewake") return "worked"
    if (ok === "paused") return "idle"
    if ((ok === "gated" || !ok) && this.breakerUntil > Date.now()) return this.breakerUntil - Date.now()
    return "worked"
  }

  private async embedWorkItems(
    work: { dataSourceId: string; sha: string; text: string; rows: { id: number; content_sha256: string; embed_attempts: number }[] }[],
    modelKey: string,
    bisecting: boolean,
  ): Promise<boolean | "paused" | "rewake" | "gated"> {
    if (this.stopped) return false
    const emb = this.cfg
    const texts = work.map((w) => w.text)
    const expectedDim = expectedEmbeddingDim(emb)
    const gen = this.resetGen

    try {
      if (bisecting) {
        if (hostDiskLow(this.ctx)) {
          throw new EnvGateError("host_disk_low", "Server is low on disk space; pausing embedding indexing.", 30_000)
        }
        if (emb.mode === "api") {
          const blocked = spendBlocked(this.ctx, null)
          if (blocked === "paused") {
            throw new EnvGateError("paused", "hortus is paused; embedding indexing is waiting.")
          }
          if (blocked === "global_daily_usd") {
            throw new EnvGateError("global_daily_usd", "Today's global spending limit was reached; embedding indexing resumes at 00:00 UTC.", 60_000)
          }
        }
      }

      let vectors: Float32Array[]
      let tokens = 0
      let usd = 0
      if (this.ctx.embed) {
        const res = await this.ctx.embed({ texts, mode: "passage" })
        if (res.vectors.length !== texts.length) throw new Error("Embedding batch returned wrong vector count.")
        vectors = res.vectors.map((v) => validateAndNormalizeVector(v, expectedDim))
        tokens = res.tokens ?? 0
        usd = res.usd ?? 0
      } else if (emb.mode === "local") {
        const preset = presetFor(emb)!
        vectors = await this.runLocalWorker(preset, texts, "backfill", BACKFILL_API_TIMEOUT_MS)
      } else {
        const res = await this.runApiEmbed(texts, "passage", BACKFILL_API_TIMEOUT_MS)
        vectors = res.vectors
        tokens = res.tokens
        usd = res.usd
      }

      if (this.stopped) return false

      if (emb.mode === "api" && (tokens > 0 || usd > 0)) {
        recordUsage(this.ctx, null, tokens, usd)
      }

      if (this.jobs.some((j) => j.mode === "embeddings" || j.mode === "purge_embeddings") || this.startupResetPending) {
        return "rewake"
      }

      this.ctx.db.tx(() => {
        for (let i = 0; i < work.length; i++) {
          const blob = vectorToBlob(vectors[i]!)
          for (const row of work[i]!.rows) {
            this.ctx.db.run(
              `UPDATE data_source_chunks
               SET embedding = ?, embedding_model = ?, embed_attempts = 0, retry_after = NULL, embed_error = NULL
               WHERE id = ? AND content_sha256 = ? AND embedding IS NULL`,
              blob,
              modelKey,
              row.id,
              row.content_sha256,
            )
          }
        }
      })
      this.consecutiveFailures = 0
      this.breakerUntil = 0
      this.setDegradedReason(null)
      return true
    } catch (error) {
      if (this.stopped) return false
      if (error instanceof EnvGateError) {
        if (error.code === "policy_changed") return this.resetGen !== gen || this.rewake ? "rewake" : "paused"
        if (this.resetGen !== gen) return "rewake"
        if (error.code === "paused") {
          this.setDegradedReason(scrubError(error.message))
          return this.rewake ? "rewake" : "paused"
        }
        this.setDegradedReason(scrubError(error.message))
        if (error.retryAfterMs) {
          this.breakerUntil = Date.now() + error.retryAfterMs
        } else {
          this.consecutiveFailures++
          this.tripBreaker(this.consecutiveFailures - 1)
        }
        return "gated"
      }
      if (this.resetGen !== gen) return "rewake"
      if (error instanceof ApiClientError && work.length > 1) {
        const mid = Math.floor(work.length / 2)
        const leftOk = await this.embedWorkItems(work.slice(0, mid), modelKey, true)
        if (this.stopped) return false
        if (leftOk === "paused" || leftOk === "rewake" || leftOk === "gated") return leftOk
        const rightOk = await this.embedWorkItems(work.slice(mid), modelKey, true)
        if (this.stopped) return false
        if (rightOk === "paused" || rightOk === "rewake" || rightOk === "gated") return rightOk
        if (!leftOk && !rightOk && !bisecting) this.recordBatchFailure(error.message)
        return leftOk || rightOk
      }

      const msg = scrubError(error instanceof Error ? error.message : String(error))
      const terminal = error instanceof ApiClientError
      this.ctx.db.tx(() => {
        for (const item of work) {
          for (const row of item.rows) {
            const nextAttempts = terminal ? 5 : Math.min(5, row.embed_attempts + 1)
            const retryAfter = nextAttempts < 5 ? new Date(Date.now() + RETRY_DELAYS_MS[nextAttempts - 1]!).toISOString() : null
            this.ctx.db.run(
              `UPDATE data_source_chunks
               SET embedding_model = ?, embed_attempts = ?, retry_after = ?, embed_error = ?
               WHERE id = ? AND content_sha256 = ? AND embedding IS NULL AND embed_attempts < 5`,
              modelKey,
              nextAttempts,
              retryAfter,
              msg,
              row.id,
              row.content_sha256,
            )
          }
        }
      })
      if (!bisecting) this.recordBatchFailure(msg)
      return false
    }
  }

  private runMismatchedDimResetBatch(expectedByteLength: number): number {
    const key = this.modelKey()
    if (!key) return 0
    return this.ctx.db.tx(
      () =>
        this.ctx.db.run(
          `UPDATE data_source_chunks
           SET embedding = NULL, embedding_model = NULL, embed_attempts = 0, retry_after = NULL, embed_error = NULL
           WHERE id IN (
             SELECT id FROM data_source_chunks
             WHERE embedding IS NOT NULL AND embedding_model = ? AND length(embedding) != ?
             LIMIT 500
           )`,
          key,
          expectedByteLength,
        ).changes,
    )
  }

  resetMismatchedDimensionChunks(expectedByteLength: number): void {
    const changed = this.runMismatchedDimResetBatch(expectedByteLength)
    if (changed > 0) {
      this.mismatchedDimBytes = expectedByteLength
      this.wake()
    }
  }

  private recordBatchFailure(reason: string): void {
    this.consecutiveFailures++
    if (this.consecutiveFailures >= 3) {
      this.setDegradedReason(reason)
      this.tripBreaker(this.consecutiveFailures - 3)
    }
  }

  private tripBreaker(step: number): void {
    const idx = Math.min(BREAKER_DELAYS_MS.length - 1, Math.max(0, step))
    this.breakerUntil = Date.now() + BREAKER_DELAYS_MS[idx]!
  }
}

export function writeDocChunksInTx(
  ctx: Ctx,
  docRowid: number,
  dataSourceId: string,
  activeModelKey: string,
  chunks: { chunkIndex: number; charStart: number; charEnd: number; lineStart: number; lineEnd: number; contentSha256: string }[],
): void {
  const reusable = new Map<string, Buffer>()
  if (chunks.length > 0) {
    const uniqueHashes = [...new Set(chunks.map((c) => c.contentSha256))]
    for (let i = 0; i < uniqueHashes.length; i += 200) {
      const slice = uniqueHashes.slice(i, i + 200)
      const rows = ctx.db.all<{ content_sha256: string; embedding: Buffer }>(
        `SELECT content_sha256, embedding FROM data_source_chunks
         WHERE data_source_id = ? AND embedding_model = ? AND embedding IS NOT NULL AND content_sha256 IN (${slice.map(() => "?").join(", ")})`,
        dataSourceId,
        activeModelKey,
        ...slice,
      )
      for (const r of rows) if (!reusable.has(r.content_sha256)) reusable.set(r.content_sha256, r.embedding)
    }
  }

  ctx.db.run("DELETE FROM data_source_chunks WHERE doc_rowid = ?", docRowid)
  for (const chunk of chunks) {
    const vec = reusable.get(chunk.contentSha256) ?? null
    ctx.db.run(
      `INSERT INTO data_source_chunks (doc_rowid, data_source_id, chunk_index, char_start, char_end, line_start, line_end, content_sha256, embedding, embedding_model, embed_attempts, retry_after, embed_error)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL)`,
      docRowid,
      dataSourceId,
      chunk.chunkIndex,
      chunk.charStart,
      chunk.charEnd,
      chunk.lineStart,
      chunk.lineEnd,
      chunk.contentSha256,
      vec,
      vec ? activeModelKey : null,
    )
  }
}
