import { expect, test } from "vitest"

import { webFetchCached } from "../src/daemon/engine/web.ts"
import { serve } from "./engine-helpers.ts"
import { addSession, world } from "./helpers.ts"

test("aborting webFetchCached during HTML conversion rejects and does not poison the cache or leak a closed session", async () => {
  const { ctx, alice, teamWs } = world()
  const sessionId = addSession(ctx, teamWs, { actor: alice })
  const html = `<html><body><main>${"<p>hello world</p>".repeat(25_000)}</main></body></html>`
  const abort = new AbortController()
  let first = true
  await serve(ctx, (_req, res) => {
    res.writeHead(200, { "content-type": "text/html", connection: "close" })
    if (first) {
      first = false
      res.on("finish", () => {
        setTimeout(() => {
          abort.abort(new Error("stopped"))
          ctx.runtime.killSession(sessionId)
        }, 25)
      })
    }
    res.end(html)
  })

  await expect(webFetchCached(ctx, sessionId, "plan", { allow: "none" }, "http://151.101.1.1/page", abort.signal)).rejects.toThrow()
  expect(ctx.runtime.webCache.has(sessionId)).toBe(false)

  const second = await webFetchCached(ctx, sessionId, "plan", { allow: "none" }, "http://151.101.1.1/page", new AbortController().signal)
  expect(second.text).toContain("hello world")
  expect(second.text).not.toContain("could not be turned into text")
})
