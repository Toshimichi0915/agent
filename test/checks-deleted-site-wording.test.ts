import { expect, test } from "vitest"

import { operatorCheck } from "../src/daemon/engine/checks.ts"
import { createSchedule } from "../src/daemon/engine/schedules.ts"
import { createSite, deleteSite } from "../src/daemon/web/sites.ts"
import { world } from "./helpers.ts"
import { siteInput, webContext } from "./web-helpers.ts"

test("a web app check whose app was deleted says the app was deleted, not that none was chosen", async () => {
  const { ctx, alice, teamWs } = world()
  webContext(ctx)
  const siteId = await createSite(ctx, alice, teamWs, { ...siteInput(5050), enabled: false })
  const id = createSchedule(ctx, alice, teamWs, {
    name: "app health",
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
    checkConfig: { path: "/health" },
  })
  deleteSite(ctx, alice, siteId)

  const run = await operatorCheck(ctx, id, true)
  expect(run.status).toBe("check_error")
  expect(run.error).toMatch(/deleted/)
})
