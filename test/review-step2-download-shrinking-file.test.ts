import { truncateSync, writeFileSync } from "node:fs"
import { request, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { join } from "node:path"
import { createAdaptorServer } from "@hono/node-server"
import { afterEach, expect, test } from "vitest"

import { getWorkspace } from "../src/daemon/core/acl.ts"
import { createConsoleSession } from "../src/daemon/core/auth.ts"
import { createApp } from "../src/daemon/http/app.ts"
import { world } from "./helpers.ts"

const servers: Server[] = []
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections()
    server.close()
  }
})

test("a download whose file shrinks while it is being sent ends promptly as a failed transfer instead of stalling the browser", async () => {
  const w = world()
  const file = join(getWorkspace(w.ctx, w.teamWs)!.fs_path, "workspace", "build.log")
  writeFileSync(file, Buffer.alloc(32 * 1024 * 1024, 0x61))
  const token = createConsoleSession(w.ctx, w.bob.id, { address: "test", device: "test" })
  const server = createAdaptorServer({ fetch: createApp(w.ctx).fetch }) as Server
  servers.push(server)
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  const port = (server.address() as AddressInfo).port
  const started = Date.now()
  const outcome = await new Promise<string>((resolve) => {
    const req = request(
      { host: "127.0.0.1", port, path: `/api/workspaces/${w.teamWs}/download/build.log`, headers: { host: "localhost:7443", cookie: `hortus=${token}` } },
      (res) => {
        res.pause()
        truncateSync(file, 1024)
        setTimeout(() => res.resume(), 100)
        res.on("end", () => resolve("complete"))
        res.on("error", () => resolve("failed"))
        res.on("aborted", () => resolve("failed"))
      },
    )
    req.on("error", () => resolve("failed"))
    req.end()
    setTimeout(() => resolve("stalled"), 3000)
  })
  expect(outcome).toBe("failed")
  expect(Date.now() - started).toBeLessThan(3000)
})
