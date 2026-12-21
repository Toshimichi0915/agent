import { expect, test } from "vitest"

import { getWorkspace } from "../src/daemon/core/acl.ts"
import { appendLog, readLog, webVmOf } from "../src/daemon/web/sandbox.ts"
import { addSite } from "../src/daemon/web/sites.ts"
import { world } from "./helpers.ts"
import { fakeWebVms, freePort, siteInput, until, webContext } from "./web-helpers.ts"

test("a secret in a long line of app output stays hidden when the line arrives in two pieces", async () => {
  const w = world()
  webContext(w.ctx)
  fakeWebVms(w.ctx)
  const id = await addSite(w.ctx, getWorkspace(w.ctx, w.teamWs)!, w.alice, siteInput(await freePort(), { command: "sleep 600" }), { enabled: true })
  await until(() => webVmOf(w.ctx, w.teamWs)?.status === "running", "the sandbox")
  const secret = "s3cr3t-value-0123456789"
  webVmOf(w.ctx, w.teamWs)!.scrubber.add("api", [secret])
  const filler = "x".repeat(8190)
  appendLog(w.ctx, w.teamWs, id, "out", filler + secret.slice(0, 10))
  appendLog(w.ctx, w.teamWs, id, "out", `${secret.slice(10)}\n`)
  const text = readLog(w.ctx, id)
    .lines.map((line) => line.text)
    .join("")
  expect(text).not.toContain(secret.slice(0, 10))
})
