import { expect, test } from "vitest"

import { createCredential, setResourceEnabled } from "../src/daemon/core/resources.ts"
import { operatorCheck } from "../src/daemon/engine/checks.ts"
import { createSchedule } from "../src/daemon/engine/schedules.ts"
import { webVmOf } from "../src/daemon/web/sandbox.ts"
import { createSite } from "../src/daemon/web/sites.ts"
import { world } from "./helpers.ts"
import { fakeWebVms, freePort, siteInput, until, webContext } from "./web-helpers.ts"

type Sink = { data(chunk: Buffer, stderr: boolean): void; eof(): void; close(): void }

function answering(body: string) {
  return {
    size: 0,
    async open() {
      let sink: Sink | null = null
      let answered = false
      let closed = false
      const answer = async () => {
        const bytes = Buffer.from(body)
        sink!.data(Buffer.from(`HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ncontent-length: ${bytes.length}\r\nconnection: close\r\n\r\n`), false)
        for (let at = 0; at < bytes.length && !closed; at += 64 * 1024) {
          await new Promise((resolve) => setImmediate(resolve))
          if (!closed) sink!.data(bytes.subarray(at, at + 64 * 1024), false)
        }
        if (closed) return
        sink!.eof()
        sink!.close()
      }
      return {
        onDrain: () => {},
        attach: (s: Sink) => void (sink = s),
        consumed: () => {},
        eof: () => {},
        close: () => void (closed = true),
        send() {
          if (answered) return true
          answered = true
          setImmediate(() => void answer())
          return true
        },
      }
    },
  }
}

test("a web app check whose answer is cut at 1 MB inside a multi-byte character of an app credential shows no part of that credential", async () => {
  const w = world()
  const { ctx, alice, teamWs } = w
  webContext(ctx)
  fakeWebVms(ctx)
  const owner = ctx.db.get<{ owner_id: string }>("SELECT owner_id FROM workspaces WHERE id = ?", teamWs)!.owner_id
  const secret = "api-keyç-TOKEN-secret-value"
  const token = createCredential(ctx, alice, {
    scope: `group:${owner}`,
    kind: "env",
    name: "api",
    description: "",
    confidentiality: "PRIVATE",
    acl: [],
    targetDomains: [],
    env: [{ key: "TOKEN", value: secret, secret: true }],
  })
  setResourceEnabled(ctx, alice, teamWs, "credential", token, true)
  const siteId = await createSite(ctx, alice, teamWs, { ...siteInput(await freePort()), credentialIds: [token], enabled: true })
  await until(() => webVmOf(ctx, teamWs)?.sites.get(siteId)?.state === "running", "the app")
  webVmOf(ctx, teamWs)!.handle!.mux = answering(`${"a".repeat(1024 * 1024 - 8)}${secret} and more`) as never

  const id = createSchedule(ctx, alice, teamWs, {
    name: "site health",
    mode: "script",
    prompt: "",
    credentialIds: [],
    mcpServerIds: [],
    rrule: "FREQ=HOURLY",
    dtstart: "2026-01-01T00:00:00",
    tzid: "UTC",
    maxRuntimeMin: 30,
    enabled: true,
    checkKind: "web_site",
    checkWebSiteId: siteId,
    checkConfig: { path: "/" },
  })
  const run = await operatorCheck(ctx, id, true)
  expect(run.output).toContain("Only the first 1 MB")
  expect(run.output).not.toContain(secret.slice(0, 7))
})
