import { generateKeyPairSync } from "node:crypto"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { afterEach, expect, test } from "vitest"

import { createIntegration, getIntegration, updateIntegration } from "../src/daemon/core/integrations.ts"
import { githubAppSlug } from "../src/daemon/platforms.ts"
import { world } from "./helpers.ts"

const OLD_BASE = "http://151.101.1.1"
const NEW_BASE = "http://151.101.65.1"
const pem = () =>
  generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } })
    .privateKey

const closers: (() => void)[] = []
afterEach(() => closers.splice(0).forEach((close) => close()))

test("a GitHub App slug looked up from the old api_base while the integration is edited is not cached for the new server", async () => {
  const { ctx, root } = world()
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  let asked!: () => void
  const requested = new Promise<void>((resolve) => (asked = resolve))

  const server = createServer(async (req, res) => {
    for await (const _ of req) void _
    const send = (json: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(json))
    if (new URL(req.url!, "http://x").pathname !== "/app") return res.writeHead(404).end("{}")
    if (req.headers.host === new URL(OLD_BASE).host) {
      asked()
      await gate
      return send({ slug: "old-app" })
    }
    return send({ slug: "new-app" })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  closers.push(() => (server.closeAllConnections(), server.close()))
  const { port } = server.address() as AddressInfo
  ctx.runtime.egressOverrides = { route: () => ({ host: "127.0.0.1", port }) }

  const id = createIntegration(ctx, root, {
    name: "gh",
    platform: "github",
    config: { app_id: "1", private_key: pem(), webhook_secret: "s", api_base: OLD_BASE },
  })
  const inFlight = githubAppSlug(ctx, getIntegration(ctx, id)!)
  await requested
  updateIntegration(ctx, root, id, { name: "gh", config: { app_id: "1", private_key: pem(), webhook_secret: "s", api_base: NEW_BASE } })
  release()
  expect(await inFlight).toBe("old-app")

  expect(await githubAppSlug(ctx, getIntegration(ctx, id)!)).toBe("new-app")
})
