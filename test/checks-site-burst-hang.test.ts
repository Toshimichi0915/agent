import { setTimeout as sleep } from "node:timers/promises"
import { expect, test } from "vitest"

import { checkInFlight, operatorCheck } from "../src/daemon/engine/checks.ts"
import { createSchedule } from "../src/daemon/engine/schedules.ts"
import { webVmOf } from "../src/daemon/web/sandbox.ts"
import { createSite } from "../src/daemon/web/sites.ts"
import { world } from "./helpers.ts"
import { fakeWebVms, freePort, siteInput, until, webContext } from "./web-helpers.ts"

type Sink = { data(chunk: Buffer, stderr: boolean): void; eof(): void; close(): void }

function dyingMidAnswer(promised: number, sent: Buffer) {
  return {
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
            sink!.data(Buffer.from(`HTTP/1.1 200 OK\r\ncontent-type: text/plain\r\ncontent-length: ${promised}\r\nconnection: close\r\n\r\n`), false)
            sink!.data(sent, false)
            sink!.eof()
            sink!.close()
          })
          return true
        },
      }
    },
  }
}

test("a web app check whose app dies halfway through its answer finishes within its time limit instead of hanging", async () => {
  const w = world()
  const { ctx, alice, teamWs } = w
  webContext(ctx)
  fakeWebVms(ctx)
  const siteId = await createSite(ctx, alice, teamWs, { ...siteInput(await freePort()), enabled: true })
  await until(() => webVmOf(ctx, teamWs)?.sites.get(siteId)?.state === "running", "the app")
  webVmOf(ctx, teamWs)!.handle!.mux = dyingMidAnswer(1000, Buffer.from("partial answer")) as never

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
  const settled = await Promise.race([operatorCheck(ctx, id, true), sleep(10_000, "still running")])
  expect(settled).not.toBe("still running")
  expect(checkInFlight(ctx, id)).toBe(false)
}, 15_000)
