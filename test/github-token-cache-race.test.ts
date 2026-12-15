import { generateKeyPairSync } from "node:crypto"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { afterEach, expect, test } from "vitest"

import { createDataSource } from "../src/daemon/core/data-sources.ts"
import { createIntegration, updateIntegration } from "../src/daemon/core/integrations.ts"
import { syncDataSource } from "../src/daemon/core/sync.ts"
import { world } from "./helpers.ts"

const OLD_BASE = "http://151.101.1.1"
const NEW_BASE = "http://151.101.65.1"
const pem = () =>
  generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } })
    .privateKey

const closers: (() => void)[] = []
afterEach(() => closers.splice(0).forEach((close) => close()))

test("an installation token fetched from the old api_base is not sent to the new api_base when the integration changes during a sync", async () => {
  const { ctx, root } = world()
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  let tokenRequested!: () => void
  const requested = new Promise<void>((resolve) => (tokenRequested = resolve))
  const seen: { host: string; path: string; authorization: string | undefined }[] = []

  const server = createServer(async (req, res) => {
    for await (const _ of req) void _
    const host = req.headers.host!
    const path = new URL(req.url!, "http://x").pathname
    seen.push({ host, path, authorization: req.headers.authorization })
    const send = (json: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(json))
    if (path === "/repos/acme/app/installation") return send({ id: 1 })
    if (path === "/app/installations/1/access_tokens") {
      if (host === new URL(OLD_BASE).host) {
        tokenRequested()
        await gate
        return send({ token: "ghs_from_old_server", expires_at: new Date(Date.now() + 3600_000).toISOString() })
      }
      return send({ token: "ghs_from_new_server", expires_at: new Date(Date.now() + 3600_000).toISOString() })
    }
    if (path === "/repos/acme/app/issues") return send([])
    res.writeHead(404).end("{}")
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  closers.push(() => (server.closeAllConnections(), server.close()))
  const { port } = server.address() as AddressInfo
  ctx.runtime.egressOverrides = { route: () => ({ host: "127.0.0.1", port }) }

  const integrationId = createIntegration(ctx, root, { name: "gh", platform: "github", config: { app_id: "1", private_key: pem(), api_base: OLD_BASE } })
  const { id } = createDataSource(ctx, root, {
    kind: "github",
    name: "gh",
    integrationId,
    confidentiality: "PUBLIC",
    integrity: "TAINTED",
    sourceConfig: JSON.stringify({ repo: "acme/app" }),
    acl: [],
  })

  const running = syncDataSource(ctx, id)
  await requested
  updateIntegration(ctx, root, integrationId, { name: "gh", config: { app_id: "1", private_key: pem(), api_base: NEW_BASE } })
  release()
  await running

  await syncDataSource(ctx, id)

  const toNewServer = seen.filter((request) => request.host === new URL(NEW_BASE).host && request.path === "/repos/acme/app/issues")
  expect(toNewServer).toHaveLength(1)
  expect(toNewServer[0]!.authorization).not.toBe("Bearer ghs_from_old_server")
})
