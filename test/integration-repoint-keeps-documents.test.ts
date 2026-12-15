import { generateKeyPairSync } from "node:crypto"
import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { afterEach, expect, test } from "vitest"

import { createDataSource, getDocument } from "../src/daemon/core/data-sources.ts"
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

const issue = (number: number, title: string, updated: string) => ({
  number,
  title,
  body: "body",
  state: "open",
  html_url: `https://example.com/${number}`,
  created_at: updated,
  updated_at: updated,
  comments: 0,
  user: { login: "someone" },
  labels: [],
})

test("pointing the GitHub integration at another server discards the old server's documents and cursor, like changing the integration of a data source", async () => {
  const { ctx, root } = world()
  const oldIssue = issue(1, "from the old server", new Date(Date.now() - 3600_000).toISOString())
  const newIssue = issue(7, "from the new server", new Date(Date.now() - 5 * 86400_000).toISOString())

  const server = createServer(async (req, res) => {
    for await (const _ of req) void _
    const url = new URL(req.url!, "http://x")
    const send = (json: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(json))
    if (url.pathname === "/repos/acme/app/installation") return send({ id: 1 })
    if (url.pathname === "/app/installations/1/access_tokens") return send({ token: "t", expires_at: new Date(Date.now() + 3600_000).toISOString() })
    if (url.pathname === "/repos/acme/app/issues") {
      const since = url.searchParams.get("since") ?? ""
      const issues = req.headers.host === new URL(OLD_BASE).host ? [oldIssue] : [newIssue]
      return send(issues.filter((i) => i.updated_at >= since))
    }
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
  await syncDataSource(ctx, id)
  expect(getDocument(ctx, id, "issues/1")).toBeDefined()

  updateIntegration(ctx, root, integrationId, { name: "gh", config: { app_id: "1", private_key: pem(), api_base: NEW_BASE } })
  await syncDataSource(ctx, id)

  expect(getDocument(ctx, id, "issues/7")).toBeDefined()
  expect(getDocument(ctx, id, "issues/1")).toBeUndefined()
})
