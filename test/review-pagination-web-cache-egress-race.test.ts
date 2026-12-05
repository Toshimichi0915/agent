import { expect, test } from "vitest"

import { updateNetwork } from "../src/daemon/core/egress.ts"
import { webFetchCached } from "../src/daemon/engine/web.ts"
import { serve } from "./engine-helpers.ts"
import { addSession, world } from "./helpers.ts"

test("webFetchCached does not cache a page when egress policy changes while the fetch is in flight", async () => {
  const { ctx, root, alice, teamWs } = world()
  const sessionId = addSession(ctx, teamWs, { actor: alice })
  const html = `<html><body><main>${"<p>sensitive internal body</p>".repeat(25_000)}</main></body></html>`
  let policyUpdated = false
  await serve(ctx, (_req, res) => {
    res.writeHead(200, { "content-type": "text/html", connection: "close" })
    if (!policyUpdated) {
      policyUpdated = true
      res.on("finish", () => {
        setTimeout(() => {
          updateNetwork(ctx, root, {
            dnsResolvers: ctx.config.network.dns_resolvers,
            internalDnsZones: [],
            egressDenyCidrs: ["151.101.1.1/32"],
            egressAllowCidrs: [],
          })
        }, 25)
      })
    }
    res.end(html)
  })

  await webFetchCached(ctx, sessionId, "execution", { allow: "workspace", workspaceId: teamWs }, "http://151.101.1.1/secret", new AbortController().signal)

  await expect(
    webFetchCached(ctx, sessionId, "execution", { allow: "workspace", workspaceId: teamWs }, "http://151.101.1.1/secret", new AbortController().signal),
  ).rejects.toThrow()
})
