import { mkdirSync } from "node:fs"
import { request, type IncomingHttpHeaders } from "node:http"
import { createServer, type AddressInfo } from "node:net"
import { join } from "node:path"
import { duplexPair } from "node:stream"
import { setTimeout as sleep } from "node:timers/promises"

import type { Ctx } from "../src/daemon/context.ts"
import { getUser, getWorkspace } from "../src/daemon/core/acl.ts"
import { ApiError } from "../src/daemon/errors.ts"
import { ExecChannel } from "../src/daemon/vm/channel.ts"
import type { Vm, VmSpec } from "../src/daemon/vm/vm.ts"
import { webVmOf } from "../src/daemon/web/sandbox.ts"
import { addSite } from "../src/daemon/web/sites.ts"
import { serve } from "../src/exec/server.ts"
import { serveShell } from "../src/exec/shell.ts"
import { createWebHost } from "../src/exec/web.ts"
import type { WebSiteInput } from "../src/shared/api.ts"
import type { ExecEvent } from "../src/shared/exec.ts"
import { portOf } from "./login-helpers.ts"
import { cleanup } from "./vm-helpers.ts"

export type FakeWebVm = { spec: VmSpec; destroyed: boolean; destroy(): void; crash(): void }

export const BASE_DOMAIN = "apps.test"

export function webContext(ctx: Ctx, consoleUrl = "http://hortus.test:8080"): Ctx {
  ctx.config.web.base_domain = BASE_DOMAIN
  ctx.config.console.base_url = consoleUrl
  ctx.config.workspaces.min_free_disk_mb = 0
  return ctx
}

export function fakeWebVms(ctx: Ctx, options: { hold?: () => Promise<void> } = {}): FakeWebVm[] {
  const booted: FakeWebVm[] = []
  cleanup(() => {
    for (const state of ctx.runtime.webVms.values()) if (state.retry) clearTimeout(state.retry)
    ctx.runtime.webVms.clear()
  })
  ctx.bootVm = async (spec) => {
    if (spec.kind !== "web") throw new Error(`unexpected ${spec.kind} sandbox`)
    await options.hold?.()
    if (spec.signal?.aborted) throw new ApiError(503, "vm_boot_cancelled", "Starting the sandbox was cancelled.")
    const n = booted.length
    const [execHost, execGuest] = duplexPair()
    const [webHost, webGuest] = duplexPair()
    const secretsDir = join(ctx.paths.home, `web-secrets-${n}`)
    mkdirSync(secretsDir, { recursive: true, mode: 0o700 })
    let emit: (event: ExecEvent) => void = () => {}
    const host = createWebHost({
      workspace: join(spec.share!, "workspace"),
      secretsDir,
      baseEnv: { PATH: process.env.PATH, HOME: ctx.paths.home, LANG: "C.UTF-8" },
      emit: (event) => emit(event),
      graceMs: 1000,
      probeMs: 30,
      backoffMs: [50, 100, 150, 200, 250, 300],
    })
    emit = serve(
      { onData: (listener) => void execGuest.on("data", listener), write: (text) => void execGuest.write(text) },
      { web_sites: host.web_sites, web_restart: host.web_restart, web_shutdown: host.web_shutdown },
      "web",
    ).emit
    const shell = serveShell(portOf(webGuest), {
      cwd: spec.share!,
      sftpServer: "",
      agentDir: join(ctx.paths.home, `agent-${n}`),
      env: {},
      dial: host.dial,
    })
    let exit = () => {}
    const exited = new Promise<void>((resolve) => (exit = resolve))
    const channel = new ExecChannel(execHost)
    const stop = () => {
      if (record.destroyed) return false
      record.destroyed = true
      void host.web_shutdown()
      shell.stop()
      execHost.destroy()
      webHost.destroy()
      return true
    }
    const record: FakeWebVm = {
      spec,
      destroyed: false,
      destroy: () => void (stop() && exit()),
      crash: () => void (stop() && exit()),
    }
    booted.push(record)
    cleanup(stop)
    await channel.ready
    return { id: `web_${n}`, kind: "web", web: webHost, exec: channel, exited, destroy: record.destroy, console: "" } as unknown as Vm
  }
  return booted
}

export async function freePort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address() as AddressInfo
  await new Promise((resolve) => server.close(resolve))
  return port
}

export const echoApp = `node -e 'require("http").createServer((q, s) => { let b = ""; q.on("data", (c) => (b += c)); q.on("end", () => s.writeHead(200, { "content-type": "application/json", "set-cookie": ["app=1; Domain=apps.test; Path=/", "hortus-web=stolen", "=bad", "nocolon"] }).end(JSON.stringify({ method: q.method, url: q.url, headers: q.headers, body: b, env: { TOKEN: process.env.TOKEN ?? null, PORT: process.env.PORT } }))) }).listen(Number(process.env.PORT), "127.0.0.1")'`

export function siteInput(port: number, overrides: Partial<WebSiteInput> = {}): WebSiteInput {
  return { name: "demo", subdomain: "demo", command: echoApp, port, cwd: ".", visibility: "public", credentialIds: [], ...overrides }
}

export async function hostedSite(ctx: Ctx, workspaceId: string, userId: string, input: WebSiteInput): Promise<string> {
  const id = await addSite(ctx, getWorkspace(ctx, workspaceId)!, getUser(ctx, userId)!, input, { enabled: true })
  await until(() => webVmOf(ctx, workspaceId)?.sites.get(id)?.state === "running", `app ${input.name} to start`)
  return id
}

export async function until(check: () => boolean, what: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(20)
  }
}

export type Reply = { status: number; headers: IncomingHttpHeaders; body: string }

export function send(port: number, options: { host: string; path?: string; method?: string; headers?: Record<string, string>; body?: string }): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: "127.0.0.1", port, path: options.path ?? "/", method: options.method ?? "GET", headers: { host: options.host, ...options.headers } },
      (res) => {
        let body = ""
        res.setEncoding("utf8")
        res.on("data", (chunk) => (body += chunk))
        res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body }))
        res.on("error", reject)
      },
    )
    req.on("error", reject)
    req.end(options.body)
  })
}
