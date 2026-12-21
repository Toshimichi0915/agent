#!/usr/bin/env node
import { mkdirSync, readFileSync } from "node:fs"
import type { Server } from "node:http"
import { createServer as createHttpsServer } from "node:https"
import { fileURLToPath } from "node:url"
import { createAdaptorServer } from "@hono/node-server"

import { assertSocketPath, claimHome, serveCli } from "./cli-server.ts"
import { imageCacheOf } from "./containers/mirror.ts"
import { createContext } from "./context.ts"
import { enforceDisk } from "./core/disk.ts"
import { refreshHardBlocked } from "./core/egress.ts"
import { revalidate } from "./core/revalidate.ts"
import { syncAll } from "./core/sync.ts"
import { pollDiscord } from "./core/triggers.ts"
import { sweepTrash } from "./core/workspaces.ts"
import { shutdownChecks } from "./engine/checkvm.ts"
import { closeInactiveSessions, recoverSessions } from "./engine/recovery.ts"
import { startEngine } from "./engine/run.ts"
import { skipMissedRuns } from "./engine/schedules.ts"
import { createApp } from "./http/app.ts"
import { serveVnc } from "./http/vnc.ts"
import { expandHome, resolvePaths } from "./paths.ts"
import { RelayClient } from "./relay/client.ts"
import { createEdge } from "./relay/edge.ts"
import { createPassthrough } from "./relay/passthrough.ts"
import { dropUnusedDisks, sweepDisks } from "./services/disk.ts"
import { autoBootServices, shutdownServices } from "./services/sandbox.ts"
import { voidServiceApprovals } from "./services/services.ts"
import { reachableOnlyHere, startSsh } from "./ssh/server.ts"
import { sweepShellHomes } from "./ssh/shells.ts"
import { hostProblems, reapOrphans } from "./vm/vm.ts"
import { createWebProxy, routeByHost } from "./web/proxy.ts"
import { autoBootWeb, shutdownWeb } from "./web/sandbox.ts"
import { voidWebApprovals } from "./web/sites.ts"

const HARD_BLOCK_REFRESH_MS = 60_000
const DISK_MONITOR_MS = 15_000
const INACTIVE_SWEEP_MS = 3_600_000

const refuseToStart = (error: unknown) => {
  console.error(`hortusd: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
process.on("uncaughtException", refuseToStart)

const paths = resolvePaths()
assertSocketPath(paths)
mkdirSync(paths.home, { recursive: true, mode: 0o700 })
const homeLock = await claimHome(paths)
const ctx = createContext()
reapOrphans(ctx.paths)
sweepDisks(ctx)
void sweepTrash(ctx).catch((error: Error) => console.error(`hortusd: could not finish removing deleted workspaces: ${error.message}`))
void sweepShellHomes(ctx).catch((error: Error) => console.error(`hortusd: could not finish removing old SSH home folders: ${error.message}`))
recoverSessions(ctx)
ctx.db.tx(() => skipMissedRuns(ctx))
revalidate(ctx)
voidWebApprovals(ctx)
voidServiceApprovals(ctx)
dropUnusedDisks(ctx)
imageCacheOf(ctx)
await refreshHardBlocked(ctx)
const exclusive = (task: () => Promise<void>) => {
  let running = false
  return async () => {
    if (running) return
    running = true
    await task().finally(() => (running = false))
  }
}
const background = (task: () => Promise<void>, everyMs: number) => setInterval(() => void task().catch((e) => console.error("hortusd:", e)), everyMs).unref()
background(() => refreshHardBlocked(ctx), HARD_BLOCK_REFRESH_MS)
background(
  exclusive(() => enforceDisk(ctx)),
  DISK_MONITOR_MS,
)
background(
  exclusive(() => syncAll(ctx)),
  ctx.config.integrations.sync_interval_s * 1000,
)
background(
  exclusive(() => pollDiscord(ctx)),
  ctx.config.integrations.poll_interval_s * 1000,
)
background(async () => closeInactiveSessions(ctx), INACTIVE_SWEEP_MS)
startEngine(ctx)
for (const problem of hostProblems(ctx)) console.warn(`hortusd: VMs can't start yet: ${problem}`)

const { listen, tls } = ctx.config.console
const split = listen.lastIndexOf(":")
const hostname = listen.slice(0, split).replace(/^\[|\]$/g, "")
const port = Number(listen.slice(split + 1))
const app = createApp(ctx, fileURLToPath(new URL("../../web/dist", import.meta.url)))
const server = createAdaptorServer(
  tls
    ? {
        fetch: app.fetch,
        createServer: createHttpsServer,
        serverOptions: { cert: readFileSync(expandHome(tls.cert, ctx.paths.home)), key: readFileSync(expandHome(tls.key, ctx.paths.home)) },
      }
    : { fetch: app.fetch },
)
;(server as Server).headersTimeout = 15_000
serveVnc(ctx, server as Server)
const webProxy = createWebProxy(ctx)
if (ctx.config.web.base_domain) routeByHost(ctx, server as Server, webProxy)
const cli = serveCli(ctx)
const ssh = await startSsh(ctx)
if (ssh && reachableOnlyHere(ctx)) {
  console.warn(
    `hortusd: SSH listens on ${ctx.config.ssh.listen}, which only this machine can reach, but the Console is at ${ctx.config.console.base_url}. ` +
      "Set ssh.listen to an address others can reach, or set ssh.public_host to the address of the proxy that forwards SSH here.",
  )
}
server.listen(port, hostname, () => {
  console.log(
    `hortusd listening on ${tls ? "https" : "http"}://${listen} (Console: ${ctx.config.console.base_url}${ssh ? `, SSH: ${ctx.config.ssh.listen}` : ""})`,
  )
  process.off("uncaughtException", refuseToStart)
  process.on("uncaughtException", (error) => console.error("hortusd: uncaught exception", error))
  process.on("unhandledRejection", (reason) => console.error("hortusd: unhandled rejection", reason))
  ctx.embeddings.start()
  void autoBootServices(ctx)
    .catch((error: Error) => console.error(`hortusd: starting services failed: ${error.message}`))
    .then(() => autoBootWeb(ctx))
    .catch((error: Error) => console.error(`hortusd: starting web apps failed: ${error.message}`))
  ctx.runtime.relay = new RelayClient(ctx, createPassthrough(ctx, app.fetch, webProxy, ssh), createEdge(ctx, webProxy))
  ctx.runtime.relay.settingsChanged()
})

let stopping = false
async function shutdown() {
  if (stopping) return
  stopping = true
  const sshClosed = ssh?.close()
  const relayStopped = ctx.runtime.relay?.stop(sshClosed)
  ctx.runtime.closeStreams(() => true)
  await Promise.all([sshClosed, relayStopped, shutdownWeb(ctx), shutdownServices(ctx), shutdownChecks(ctx), ctx.embeddings.stop()])
  ctx.runtime.destroyAllVms()
  reapOrphans(ctx.paths)
  server.close()
  cli.close()
  ctx.db.close()
  process.exit(0)
}
process.on("exit", () => homeLock.close())
process.on("SIGINT", () => void shutdown())
process.on("SIGTERM", () => void shutdown())
