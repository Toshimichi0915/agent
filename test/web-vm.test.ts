import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { setResourceEnabled } from "../src/daemon/core/resources.ts"
import { readLog, stopWebVm, webVmOf } from "../src/daemon/web/sandbox.ts"
import { createSite } from "../src/daemon/web/sites.ts"
import { envCredential, world } from "./helpers.ts"
import { cleanup, IMAGE, vmsUsable } from "./vm-helpers.ts"
import { until, webContext } from "./web-helpers.ts"

const APP = `
const http = require("http")
const fs = require("fs")
fs.writeFileSync("/workspace/web/started-by-app", String(process.getuid()))
console.log("listening on " + process.env.PORT)
const server = http.createServer((q, s) => {
  s.setHeader("content-type", "application/json")
  s.end(JSON.stringify({
    host: q.headers.host,
    cwd: process.cwd(),
    token: process.env.TOKEN,
    port: process.env.PORT,
    cacheIsShared: fs.existsSync("/cache/marker"),
    uploads: fs.readdirSync("/uploads").length,
    env: fs.readFileSync("/run/hortus-secrets/web/" + fs.readdirSync("/run/hortus-secrets/web")[0] + "/env.json", "utf8"),
  }))
})
server.listen(Number(process.env.PORT), process.env.ADDRESS)
`

test.skipIf(!vmsUsable())(
  "an app runs in a real web sandbox with only /workspace, its credentials and PORT, and answers through the proxy",
  async () => {
    const w = world()
    webContext(w.ctx)
    Object.assign(w.ctx.config.vm, { image_dir: IMAGE, web_scratch_mb: 1024 })
    const fsPath = w.ctx.db.get<{ fs_path: string }>("SELECT fs_path FROM workspaces WHERE id = ?", w.teamWs)!.fs_path
    mkdirSync(join(fsPath, "workspace", "web"), { recursive: true })
    writeFileSync(join(fsPath, "workspace", "web", "app.js"), APP)
    writeFileSync(join(fsPath, "cache", "marker"), "")
    const token = envCredential(w.ctx, w.alice, `group:${w.team}`, "api", ["TOKEN"])
    setResourceEnabled(w.ctx, w.alice, w.teamWs, "credential", token, true)
    cleanup(() => void stopWebVm(w.ctx, w.teamWs, null))

    const id = await createSite(w.ctx, w.alice, w.teamWs, {
      name: "demo",
      subdomain: "demo",
      command: "ADDRESS=::1 exec node app.js",
      port: 3000,
      cwd: "web",
      visibility: "public",
      credentialIds: [token],
      enabled: true,
    })
    await until(() => webVmOf(w.ctx, w.teamWs)?.sites.get(id)?.state === "running", "the app in the sandbox", 90_000)
    expect(readFileSync(join(fsPath, "workspace", "web", "started-by-app"), "utf8")).toBe("1000")
    expect(readLog(w.ctx, id).lines.map((line) => line.text)).toContain("listening on 3000")

    const mux = webVmOf(w.ctx, w.teamWs)!.handle!.mux!
    const channel = await mux.open({ kind: "tcp", conn: 0, port: 3000 })
    const body = await new Promise<string>((resolve) => {
      let text = ""
      channel.attach({ data: (chunk) => ((text += chunk), channel.consumed(chunk.length)), eof: () => {}, exit: () => {}, close: () => resolve(text) })
      channel.send(Buffer.from("GET / HTTP/1.1\r\nHost: demo.apps.test:8080\r\nConnection: close\r\n\r\n"))
    })
    const seen = JSON.parse(body.slice(body.indexOf("\r\n\r\n") + 4)) as Record<string, unknown>
    expect(seen).toMatchObject({ host: "demo.apps.test:8080", cwd: "/workspace/web", token: "api-TOKEN-secret-value", port: "3000", cacheIsShared: false })
    expect(JSON.parse(seen.env as string)).toEqual({ TOKEN: "api-TOKEN-secret-value" })
    await expect(mux.open({ kind: "tcp", conn: 0, port: 22 })).rejects.toThrow()
  },
  180_000,
)
