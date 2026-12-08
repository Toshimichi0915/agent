import { setTimeout as sleep } from "node:timers/promises"
import { expect, test } from "vitest"

import { checkInFlight, operatorCheck } from "../src/daemon/engine/checks.ts"
import { createSchedule } from "../src/daemon/engine/schedules.ts"
import { webVmOf } from "../src/daemon/web/sandbox.ts"
import { createSite } from "../src/daemon/web/sites.ts"
import { world } from "./helpers.ts"
import { fakeWebVms, freePort, siteInput, until, webContext } from "./web-helpers.ts"

test("a web app check whose sandbox never answers the connection request finishes within its time limit instead of hanging", async () => {
  const w = world()
  const { ctx, alice, teamWs } = w
  webContext(ctx)
  fakeWebVms(ctx)
  const siteId = await createSite(ctx, alice, teamWs, { ...siteInput(await freePort()), enabled: true })
  await until(() => webVmOf(ctx, teamWs)?.sites.get(siteId)?.state === "running", "the app")
  webVmOf(ctx, teamWs)!.handle!.mux = { size: 0, open: () => new Promise(() => {}) } as never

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
  expect(settled).toMatchObject({ status: "failed", error: "No answer within 5 seconds." })
  expect(checkInFlight(ctx, id)).toBe(false)
}, 15_000)
