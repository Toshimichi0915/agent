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
const OLD_HOST = new URL(OLD_BASE).host
const pem = () =>
  generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } })
    .privateKey

const closers: (() => void)[] = []
afterEach(() => closers.splice(0).forEach((close) => close()))

test("an installation token minted by the new api_base is never sent to the old api_base by a sync that started before the change", async () => {
  const { ctx, root } = world()
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  let listing!: () => void
  const listed = new Promise<void>((resolve) => (listing = resolve))
  const toOld: string[] = []

  const server = createServer(async (req, res) => {
    for await (const _ of req) void _
    const old = req.headers.host === OLD_HOST
    const path = new URL(req.url!, "http://x").pathname
    if (old) toOld.push(`${path} ${req.headers.authorization}`)
    const send = (json: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(json))
    if (path === "/repos/acme/app/installation") return send({ id: 1 })
    if (path === "/app/installations/1/access_tokens")
      return send({ token: old ? "ghs_old" : "ghs_new", expires_at: new Date(Date.now() + 3600_000).toISOString() })
    if (path === "/repos/acme/app/issues") {
      if (!old) return send([])
      listing()
      await gate
      const at = new Date().toISOString()
      return send([
        {
          number: 1,
          title: "t",
          body: "b",
          state: "open",
          html_url: "https://x/1",
          created_at: at,
          updated_at: at,
          comments: 1,
          user: { login: "a" },
          labels: [],
        },
      ])
    }
    if (path === "/repos/acme/app/issues/1/comments") return send([])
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

  const running = syncDataSource(ctx, id).catch(() => {})
  await listed
  updateIntegration(ctx, root, integrationId, { name: "gh", config: { app_id: "1", private_key: pem(), api_base: NEW_BASE } })
  await syncDataSource(ctx, id)
  release()
  await running

  expect(toOld.some((line) => line.startsWith("/repos/acme/app/issues/1/comments"))).toBe(true)
  expect(toOld.filter((line) => line.includes("ghs_new"))).toEqual([])
})
