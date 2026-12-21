import { expect, test, vi } from "vitest"

import { editConfig } from "../src/daemon/config.ts"
import { finishEnrollment, relayView, turnRelay } from "../src/daemon/relay/admin.ts"
import { beginEnrollment } from "../src/daemon/relay/store.ts"
import { leftSettingText } from "../src/shared/wording.ts"
import { testContext } from "./helpers.ts"

vi.mock("node:dns/promises", () => import("./no-dns.ts"))

const DIRECTORY = "https://localhost:1/directory"

test("with the relay off again before the restart that moves to a second relay, nobody is told to go back to the first relay's addresses", async () => {
  const ctx = testContext()
  const enroll = (endpoint: string, console_host: string, web_base_domain: string) => {
    const publicKey = beginEnrollment(ctx, endpoint, null)
    const answer = { instance_id: "demo", console_host, web_base_domain }
    return finishEnrollment(ctx, { publicKey, relay: { endpoint, ca_bundle: null, spki_pin: null }, answer }, DIRECTORY)
  }
  editConfig(ctx, (config) => {
    config.console.base_url = "https://demo.first.dev"
    config.web.base_domain = "demo.first.app"
  })
  expect(await enroll("relay.first.dev", "demo.first.dev", "demo.first.app")).toEqual({ restartNeeded: false })
  await turnRelay(ctx, false)
  expect(await enroll("relay.second.dev", "demo.second.dev", "demo.second.app")).toEqual({ restartNeeded: true })
  await turnRelay(ctx, false)

  const advice = relayView(ctx, false)!.leftWhenOff.map((left) => leftSettingText(left, "hortusd.json"))
  expect(advice).toHaveLength(2)
  expect(advice.join("\n")).not.toContain("demo.first")
})
