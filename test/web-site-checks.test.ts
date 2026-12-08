import { expect, test } from "vitest"

import { operatorCheck } from "../src/daemon/engine/checks.ts"
import { createSchedule } from "../src/daemon/engine/schedules.ts"
import { webVmOf } from "../src/daemon/web/sandbox.ts"
import { createSite } from "../src/daemon/web/sites.ts"
import { world } from "./helpers.ts"
import { fakeWebVms, freePort, siteInput, until, webContext } from "./web-helpers.ts"

type Sink = { data(chunk: Buffer, stderr: boolean): void; eof(): void; close(): void }

const cutShort = {
  size: 0,
  async open() {
    let sink: Sink | null = null
    let answered = false
    return {
      onDrain: () => {},
      attach: (s: Sink) => void (sink = s),
      consumed: () => {},
      eof: () => {},
      close: () => {},
      send() {
        if (answered) return true
        answered = true
        setImmediate(() => {
          sink!.data(Buffer.from("HTTP/1.1 200 OK\r\ncontent-length: 100\r\nconnection: close\r\n\r\nabc"), false)
          setImmediate(() => {
            sink!.eof()
            sink!.close()
          })
        })
        return true
      },
    }
  },
}

test("a web app that stops partway through its answer is reported as a broken answer, not as refusing connections", async () => {
  const { ctx, alice, teamWs } = world()
  webContext(ctx)
  fakeWebVms(ctx)
  const siteId = await createSite(ctx, alice, teamWs, { ...siteInput(await freePort()), enabled: true })
  await until(() => webVmOf(ctx, teamWs)?.sites.get(siteId)?.state === "running", "the app")
  webVmOf(ctx, teamWs)!.handle!.mux = cutShort as never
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
    checkTimeoutS: 5,
  })
  expect(await operatorCheck(ctx, id, true)).toMatchObject({ status: "failed", error: "The connection broke before the whole answer arrived." })
})
