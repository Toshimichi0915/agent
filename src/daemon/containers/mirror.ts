import { createHash } from "node:crypto"
import {
  closeSync,
  createReadStream,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs"
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http"
import { join } from "node:path"
import { duplexPair, Readable, type Duplex } from "node:stream"
import { pipeline } from "node:stream/promises"
import type { Response } from "undici"

import type { ImageCacheStatus } from "../../shared/model.ts"
import { imageParts } from "../../shared/services.ts"
import type { Ctx } from "../context.ts"
import { dispatcherFor } from "../core/egress.ts"
import { newId } from "../crypto.ts"
import { readCapped, safeFetch } from "../net/http.ts"
import type { VmKind } from "../vm/vm.ts"
import { CACHED_REGISTRIES } from "./registries.ts"

const MB = 1024 * 1024
const MAX_MANIFEST_BYTES = 16 * MB
const TAG_FRESH_MS = 15 * 60_000
const STALL_MS = 30_000
const MAX_FETCHES = 16
const MAX_FETCHES_PER_WORKSPACE = 8
const DISK_MARGIN_MB = 512
const MAX_REMEMBERED = 2000
const DISK_CHECK_BYTES = 64 * MB
const PARTIAL = ".tmp-"
const REPO = "[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*"
const DIGEST = "sha256:[a-f0-9]{64}"
const REQUEST = new RegExp(`^/v2/([a-z0-9.-]+)/(${REPO})/(?:manifests/(${DIGEST}|\\w[\\w.-]{0,127})|blobs/(${DIGEST}))$`)

type Tag = { digest: string; etag: string | null; checked: number }
type Manifest = { contentType: string; body: string }
type Target = { registry: string; repo: string }

class Refused extends Error {
  readonly status: number
  constructor(status: number) {
    super(`the registry answered ${status}`)
    this.status = status
  }
}

export class ImageCache {
  bytes = 0
  private readonly ctx: Ctx
  private readonly server: Server
  private readonly workspaces = new WeakMap<object, string>()
  private readonly tags = new Map<string, Tag>()
  private readonly tokens = new Map<string, { value: string; expires: number }>()
  private readonly downloads = new Map<string, Promise<boolean>>()
  private readonly running: string[] = []
  private readonly waiting: (() => void)[] = []
  private arriving = 0

  constructor(ctx: Ctx) {
    this.ctx = ctx
    mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    for (const name of readdirSync(this.dir)) {
      if (name.startsWith(PARTIAL)) rmSync(join(this.dir, name), { force: true })
      else this.bytes += statSync(join(this.dir, name)).size
    }
    this.server = createServer((request, response) => {
      this.answer(request, response).catch((error: unknown) => {
        if (response.headersSent) return response.destroy()
        response.writeHead(error instanceof Refused ? error.status : 502).end()
      })
    })
  }

  connect(workspaceId: string): Duplex {
    const [guest, host] = duplexPair()
    this.workspaces.set(host, workspaceId)
    this.server.emit("connection", host)
    return guest
  }

  forgetTag(image: string): void {
    const { registry, path } = imageParts(image)
    const [repo, tag = "latest"] = path.split(":")
    for (const key of [...this.tags.keys()]) if (key.startsWith(`${registry}/${repo}:${tag} `)) this.tags.delete(key)
  }

  status(): ImageCacheStatus {
    const { registry_cache_enabled, registry_cache_max_mb } = this.ctx.config.containers
    return { on: registry_cache_enabled, bytes: this.bytes, maxBytes: registry_cache_max_mb * MB }
  }

  purge(): number {
    const freed = this.bytes
    for (const name of readdirSync(this.dir)) if (!name.startsWith(PARTIAL)) rmSync(join(this.dir, name), { force: true })
    this.bytes = 0
    this.tags.clear()
    return freed
  }

  private get dir(): string {
    return this.ctx.paths.imageCache
  }

  private file(digest: string): string {
    return join(this.dir, digest.slice("sha256:".length))
  }

  private partialFile(): string {
    return join(this.dir, `${PARTIAL}${newId("b")}`)
  }

  private manifestFile(digest: string): string {
    return `${this.file(digest)}.json`
  }

  private async answer(request: IncomingMessage, response: ServerResponse): Promise<void> {
    response.setHeader("docker-distribution-api-version", "registry/2.0")
    const path = (request.url ?? "").split("?")[0]!
    if (request.method !== "GET" && request.method !== "HEAD") throw new Refused(405)
    if (path === "/v2/" || path === "/v2") return void response.writeHead(200, { "content-type": "application/json" }).end("{}")
    const [, registry = "", repo = "", ref, blob] = REQUEST.exec(path) ?? []
    if (!Object.hasOwn(CACHED_REGISTRIES, registry)) throw new Refused(404)
    const target = { registry, repo }
    if (ref) {
      const { digest, manifest } = await this.manifest(target, ref, String(request.headers.accept ?? "*/*"))
      const body = Buffer.from(manifest.body, "base64")
      response.writeHead(200, { "content-type": manifest.contentType, "content-length": body.length, "docker-content-digest": digest })
      response.end(request.method === "HEAD" ? undefined : body)
      return
    }
    await this.blob(request, response, target, blob!)
  }

  private readManifest(digest: string): Manifest | null {
    try {
      const file = this.manifestFile(digest)
      const manifest = JSON.parse(readFileSync(file, "utf8")) as Manifest
      utimesSync(file, new Date(), new Date())
      return manifest
    } catch {
      return null
    }
  }

  private async manifest(target: Target, ref: string, accept: string): Promise<{ digest: string; manifest: Manifest }> {
    const pinned = ref.startsWith("sha256:") ? ref : null
    const key = `${target.registry}/${target.repo}:${ref} ${accept}`
    const known = pinned ? null : this.tags.get(key)
    const stored = pinned || known ? this.readManifest(pinned ?? known!.digest) : null
    if (stored && (pinned || Date.now() - known!.checked < TAG_FRESH_MS)) return { digest: pinned ?? known!.digest, manifest: stored }

    const upstream = await this.fetch(target, `manifests/${ref}`, { accept, ...(stored && known?.etag ? { "if-none-match": known.etag } : {}) })
    if (upstream.status === 304 && stored) {
      known!.checked = Date.now()
      return { digest: known!.digest, manifest: stored }
    }
    const { data, truncated } = await withinStall(readCapped(upstream, MAX_MANIFEST_BYTES))
    const digest = `sha256:${createHash("sha256").update(data).digest("hex")}`
    if (truncated || (pinned && digest !== pinned)) throw new Refused(502)
    const manifest = { contentType: upstream.headers.get("content-type") ?? "application/json", body: data.toString("base64") }
    const text = JSON.stringify(manifest)
    if (this.hasRoom(text.length)) {
      const partial = this.partialFile()
      writeFileSync(partial, text)
      this.keep(partial, this.manifestFile(digest))
    }
    if (!pinned) remember(this.tags, key, { digest, etag: upstream.headers.get("etag"), checked: Date.now() })
    return { digest, manifest }
  }

  private async blob(request: IncomingMessage, response: ServerResponse, target: Target, digest: string): Promise<void> {
    const workspaceId = this.workspaces.get(request.socket) ?? ""
    if (existsSync(this.file(digest)) || (request.method === "GET" && (await this.store(workspaceId, target, digest)))) {
      return this.serveFile(request, response, digest)
    }
    await this.withSlot(workspaceId, async () => {
      const upstream = await this.fetch(target, `blobs/${digest}`)
      const length = upstream.headers.get("content-length")
      response.writeHead(200, { "docker-content-digest": digest, ...(length ? { "content-length": length } : {}) })
      if (request.method === "GET") return pipeline(Readable.fromWeb(upstream.body!), response)
      await upstream.body?.cancel()
      response.end()
    })
  }

  private store(workspaceId: string, target: Target, digest: string): Promise<boolean> {
    let download = this.downloads.get(digest)
    if (!download) {
      download = this.withSlot(workspaceId, async () => {
        const upstream = await this.fetch(target, `blobs/${digest}`)
        const length = Number(upstream.headers.get("content-length") ?? NaN)
        if (length <= this.ctx.config.containers.max_blob_mb * MB && this.hasRoom(length)) {
          await this.download(upstream, digest, length)
          return true
        }
        await upstream.body?.cancel()
        return false
      }).finally(() => this.downloads.delete(digest))
      this.downloads.set(digest, download)
    }
    return download
  }

  private async serveFile(request: IncomingMessage, response: ServerResponse, digest: string): Promise<void> {
    const file = this.file(digest)
    const { size } = statSync(file)
    utimesSync(file, new Date(), new Date())
    const range = /^bytes=(\d+)-(\d*)$/.exec(String(request.headers.range ?? ""))
    const start = range ? Number(range[1]) : 0
    const end = range?.[2] ? Math.min(Number(range[2]), size - 1) : size - 1
    if (range && start > end) return void response.writeHead(416, { "content-range": `bytes */${size}` }).end()
    response.writeHead(range ? 206 : 200, {
      "accept-ranges": "bytes",
      "content-length": end - start + 1,
      "content-type": "application/octet-stream",
      "docker-content-digest": digest,
      ...(range ? { "content-range": `bytes ${start}-${end}/${size}` } : {}),
    })
    if (request.method === "HEAD" || !size) return void response.end()
    await pipeline(createReadStream(file, { start, end }), response)
  }

  private async download(upstream: Response, digest: string, length: number): Promise<void> {
    const partial = this.partialFile()
    const fd = openSync(partial, "wx", 0o600)
    const hash = createHash("sha256")
    let received = 0
    this.arriving += length
    try {
      const reader = upstream.body!.getReader()
      for (;;) {
        const { done, value } = await withinStall(reader.read())
        if (done) break
        hash.update(value)
        writeSync(fd, value)
        const before = received
        received += value.length
        const low = Math.floor(received / DISK_CHECK_BYTES) !== Math.floor(before / DISK_CHECK_BYTES) && this.freeMb() < 0
        if (received > length || low) {
          await reader.cancel()
          throw new Refused(502)
        }
      }
      if (`sha256:${hash.digest("hex")}` !== digest) throw new Refused(502)
      this.keep(partial, this.file(digest))
    } finally {
      this.arriving -= length
      closeSync(fd)
      rmSync(partial, { force: true })
    }
  }

  private keep(partial: string, file: string): void {
    if (existsSync(file)) this.bytes -= statSync(file).size
    renameSync(partial, file)
    this.bytes += statSync(file).size
    this.evict()
  }

  private evict(): void {
    const limit = this.ctx.config.containers.registry_cache_max_mb * MB
    if (this.bytes <= limit) return
    const files = readdirSync(this.dir)
      .filter((name) => !name.startsWith(PARTIAL))
      .map((name) => ({ path: join(this.dir, name), stats: statSync(join(this.dir, name)) }))
      .sort((a, b) => a.stats.mtimeMs - b.stats.mtimeMs)
    for (const { path, stats } of files.slice(0, -1)) {
      if (this.bytes <= limit) return
      rmSync(path, { force: true })
      this.bytes -= stats.size
    }
  }

  private freeMb(): number {
    const { bavail, bsize } = statfsSync(this.dir)
    return (bavail * bsize) / MB - this.ctx.config.workspaces.min_free_disk_mb - DISK_MARGIN_MB
  }

  private hasRoom(bytes: number): boolean {
    const { registry_cache_max_mb, max_blob_mb } = this.ctx.config.containers
    return bytes >= 0 && (this.arriving + bytes) / MB <= Math.max(registry_cache_max_mb, max_blob_mb) && this.freeMb() >= bytes / MB
  }

  private async withSlot<T>(workspaceId: string, task: () => Promise<T>): Promise<T> {
    while (!this.mayRun(workspaceId)) await new Promise<void>((go) => this.waiting.push(go))
    this.running.push(workspaceId)
    try {
      return await task()
    } finally {
      this.running.splice(this.running.indexOf(workspaceId), 1)
      for (const go of this.waiting.splice(0)) go()
    }
  }

  private mayRun(workspaceId: string): boolean {
    return this.running.length < MAX_FETCHES && this.running.filter((id) => id === workspaceId).length < MAX_FETCHES_PER_WORKSPACE
  }

  private async fetch({ registry, repo }: Target, path: string, headers: Record<string, string> = {}): Promise<Response> {
    const url = `https://${CACHED_REGISTRIES[registry]}/v2/${repo}/${path}`
    const options = { dispatcher: dispatcherFor(this.ctx, { allow: "none" }), redirects: { max: 5 }, httpsOnly: true }
    const send = (token?: string) => withinStall(safeFetch(url, { ...options, headers: token ? { ...headers, authorization: `Bearer ${token}` } : headers }))
    const key = `${registry}/${repo}`
    const cached = this.tokens.get(key)
    let response = await send(cached && cached.expires > Date.now() ? cached.value : undefined)
    if (response.status === 401) {
      await response.body?.cancel()
      const challenge = response.headers.get("www-authenticate") ?? ""
      const field = (name: string) => new RegExp(`${name}="([^"]*)"`).exec(challenge)?.[1]
      if (!/^bearer /i.test(challenge) || !field("realm")) throw new Refused(404)
      const endpoint = new URL(field("realm")!)
      if (field("service")) endpoint.searchParams.set("service", field("service")!)
      endpoint.searchParams.set("scope", `repository:${repo}:pull`)
      const answer = await withinStall(safeFetch(endpoint, options))
      if (!answer.ok) throw refusal(answer)
      const {
        token,
        access_token,
        expires_in = 60,
      } = JSON.parse((await withinStall(readCapped(answer, MB))).data.toString("utf8")) as {
        token?: string
        access_token?: string
        expires_in?: number
      }
      const value = token ?? access_token
      if (!value) throw new Refused(404)
      remember(this.tokens, key, { value, expires: Date.now() + (expires_in - 10) * 1000 })
      response = await send(value)
    }
    if (!response.ok && response.status !== 304) {
      await response.body?.cancel()
      throw refusal(response)
    }
    return response
  }
}

function remember<T>(map: Map<string, T>, key: string, value: T): void {
  map.delete(key)
  map.set(key, value)
  if (map.size > MAX_REMEMBERED) map.delete(map.keys().next().value!)
}

const refusal = ({ status }: { status: number }) => new Refused(status === 401 || status === 403 || status === 404 ? 404 : status === 429 ? 503 : 502)

function withinStall<T>(promise: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout
  return Promise.race([promise, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Refused(502)), STALL_MS)))]).finally(() =>
    clearTimeout(timer),
  )
}

export const imageCacheOf = (ctx: Ctx): ImageCache => (ctx.runtime.imageCache ??= new ImageCache(ctx))

export function imageCacheServes(ctx: Ctx, kind: VmKind): boolean {
  const { registry_cache_enabled, execution_podman_enabled } = ctx.config.containers
  if (!registry_cache_enabled) return false
  return kind === "service" ? ctx.config.services.enabled : (kind === "execution" || kind === "shell") && execution_podman_enabled
}

export const connectImageCache = (ctx: Ctx, workspaceId: string): Duplex => imageCacheOf(ctx).connect(workspaceId)
