import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync, statSync, unlinkSync } from "node:fs"
import { join } from "node:path"

import { loadConfig, type Config } from "./config.ts"
import { createAuthState, type AuthState } from "./core/auth.ts"
import { EmbeddingService } from "./core/embeddings.ts"
import { recheckSearchRequests } from "./core/search-requests.ts"
import { loadOrCreateMasterKey } from "./crypto.ts"
import { Db } from "./db/index.ts"
import { reconcileCheckVms } from "./engine/checkvm.ts"
import { DEFAULT_MODEL_CATALOG_URL } from "./llm/catalog.ts"
import { createLlm, type Llm } from "./llm/index.ts"
import { expandHome, resolvePaths, type Paths } from "./paths.ts"
import { Runtime } from "./runtime.ts"
import { recheckServiceStreams } from "./services/network.ts"
import { reconcileServices } from "./services/sandbox.ts"
import { bootVm, type Vm, type VmSpec } from "./vm/vm.ts"
import { recheckWebStreams } from "./web/proxy.ts"
import { reconcileWeb } from "./web/sandbox.ts"

export type EmbedHook = (req: {
  texts: string[]
  mode: "query" | "passage"
  signal?: AbortSignal
}) => Promise<{ vectors: Float32Array[]; tokens?: number; usd?: number }>

export type Ctx = {
  paths: Paths
  db: Db
  key: Buffer
  config: Config
  runtime: Runtime
  auth: AuthState
  llm: Llm
  embeddings: EmbeddingService
  embed?: EmbedHook
  modelCatalogUrl: string
  bootVm(spec: VmSpec): Promise<Vm>
  workspacesRoot(): string
}

function mergeDir(from: string, to: string): void {
  const fromLstat = lstatSync(from, { throwIfNoEntry: false })
  if (!fromLstat) return
  const toLstat = lstatSync(to, { throwIfNoEntry: false })
  if (!toLstat) {
    renameSync(from, to)
    return
  }
  const fromStat = statSync(from, { throwIfNoEntry: false })
  const toStat = statSync(to, { throwIfNoEntry: false })
  if (fromStat && toStat && fromStat.dev === toStat.dev && fromStat.ino === toStat.ino) {
    if (fromLstat.isSymbolicLink()) unlinkSync(from)
    else if (toLstat.isSymbolicLink()) {
      unlinkSync(to)
      renameSync(from, to)
    }
    return
  }
  if (!fromStat?.isDirectory() || !toStat?.isDirectory()) {
    throw new Error(`Cannot migrate ${from} into ${to}: expected both to be directories.`)
  }
  if (fromLstat.isSymbolicLink() && toLstat.isDirectory() && readdirSync(to).length === 0) {
    rmdirSync(to)
    renameSync(from, to)
    return
  }
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const src = join(from, entry.name)
    const dst = join(to, entry.name)
    const dstLstat = lstatSync(dst, { throwIfNoEntry: false })
    if (!dstLstat) renameSync(src, dst)
    else if (entry.isFile() && dstLstat.isFile()) unlinkSync(src)
    else mergeDir(src, dst)
  }
  if (fromLstat.isSymbolicLink()) unlinkSync(from)
  else rmdirSync(from)
}

export function createContext(home?: string): Ctx {
  const paths = resolvePaths(home)
  process.umask(0o077)
  mkdirSync(paths.home, { recursive: true })
  chmodSync(paths.home, 0o700)
  mkdirSync(paths.vmRun, { recursive: true, mode: 0o700 })
  const key = loadOrCreateMasterKey(paths.masterKey, !existsSync(paths.db))
  const db = new Db(paths.db)
  try {
    mergeDir(join(paths.home, "dof_blobs"), paths.dataSourceBlobs)
  } catch (error) {
    db.close()
    throw error
  }
  const ctx: Ctx = {
    paths,
    db,
    key,
    config: loadConfig(paths),
    runtime: new Runtime(),
    auth: createAuthState(),
    llm: (call) => createLlm(ctx)(call),
    embeddings: null as unknown as EmbeddingService,
    modelCatalogUrl: process.env.HORTUS_MODEL_CATALOG_URL ?? DEFAULT_MODEL_CATALOG_URL,
    bootVm: (spec) => bootVm(ctx, spec),
    workspacesRoot: () => expandHome(ctx.config.workspaces.root_dir, paths.home),
  }
  ctx.embeddings = new EmbeddingService(ctx)
  mkdirSync(ctx.workspacesRoot(), { recursive: true, mode: 0o700 })
  let pending = false
  ctx.db.onCommit = () => {
    if (pending) return
    pending = true
    setImmediate(() => {
      pending = false
      if (!ctx.db.raw.open) return
      ctx.runtime.broadcast("changed", {})
      recheckWebStreams(ctx)
      recheckServiceStreams(ctx)
      recheckSearchRequests(ctx)
      reconcileWeb(ctx)
      reconcileServices(ctx)
      reconcileCheckVms(ctx)
      ctx.runtime.relay?.routesChanged()
    })
  }
  return ctx
}
