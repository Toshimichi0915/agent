import { chmodSync, existsSync, mkdirSync } from "node:fs"

import { loadConfig, type Config } from "./config.ts"
import { createAuthState, type AuthState } from "./core/auth.ts"
import { loadOrCreateMasterKey } from "./crypto.ts"
import { Db } from "./db/index.ts"
import { reconcileCheckVms } from "./engine/checkvm.ts"
import { DEFAULT_MODEL_CATALOG_URL } from "./llm/catalog.ts"
import { createLlm, type Llm } from "./llm/index.ts"
import { expandHome, resolvePaths, type Paths } from "./paths.ts"
import { Runtime } from "./runtime.ts"
import { bootVm, type Vm, type VmSpec } from "./vm/vm.ts"
import { recheckWebStreams } from "./web/proxy.ts"
import { reconcileWeb } from "./web/sandbox.ts"

export type Ctx = {
  paths: Paths
  db: Db
  key: Buffer
  config: Config
  runtime: Runtime
  auth: AuthState
  llm: Llm
  modelCatalogUrl: string
  bootVm(spec: VmSpec): Promise<Vm>
  workspacesRoot(): string
}

export function createContext(home?: string): Ctx {
  const paths = resolvePaths(home)
  process.umask(0o077)
  mkdirSync(paths.home, { recursive: true })
  chmodSync(paths.home, 0o700)
  mkdirSync(paths.vmRun, { recursive: true, mode: 0o700 })
  const key = loadOrCreateMasterKey(paths.masterKey, !existsSync(paths.db))
  const ctx: Ctx = {
    paths,
    db: new Db(paths.db),
    key,
    config: loadConfig(paths),
    runtime: new Runtime(),
    auth: createAuthState(),
    llm: (call) => createLlm(ctx)(call),
    modelCatalogUrl: process.env.HORTUS_MODEL_CATALOG_URL ?? DEFAULT_MODEL_CATALOG_URL,
    bootVm: (spec) => bootVm(ctx, spec),
    workspacesRoot: () => expandHome(ctx.config.workspaces.root_dir, paths.home),
  }
  mkdirSync(ctx.workspacesRoot(), { recursive: true, mode: 0o700 })
  let pending = false
  ctx.db.onCommit = () => {
    if (pending) return
    pending = true
    setImmediate(() => {
      pending = false
      ctx.runtime.broadcast("changed", {})
      recheckWebStreams(ctx)
      reconcileWeb(ctx)
      reconcileCheckVms(ctx)
    })
  }
  return ctx
}
