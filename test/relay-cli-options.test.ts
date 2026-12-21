import { expect, test } from "vitest"

import { editConfig } from "../src/daemon/config.ts"
import { beginEnrollment, completeEnrollment } from "../src/daemon/relay/store.ts"
import { certificateErrorText } from "../src/shared/wording.ts"
import { BEHIND_RELAY, RELAY_TOKEN, serverWithRelay } from "./cli-helpers.ts"
import { APPS } from "./relay-helpers.ts"

const server = (webBaseDomain = APPS) =>
  serverWithRelay((config) => {
    BEHIND_RELAY(config)
    config.web.base_domain = webBaseDomain
  })

test.each([["enroll", "--token", RELAY_TOKEN], ["login"]])(
  "a --name that can't be a host name is refused by hortus %s before the relay is asked",
  async (command, ...options) => {
    const { relay, run, at } = await server()
    relay.onEnroll = () => ({ status: 400, body: { error: "invalid_request" } })
    const { code, stderr } = await run([command, ...at, ...options, "--name", "My Server"])
    const { violations, enrollRequests } = relay
    relay.violations.length = 0
    expect({ code, requests: enrollRequests.length, violations: violations.length }).toEqual({ code: 1, requests: 0, violations: 0 })
    expect(stderr).toContain("--name")
  },
)

test("an --instance-id of the wrong form is blamed on the option, not on the relay, which wasn't even asked", async () => {
  const { run, at } = await server()
  await run(["enroll", ...at])
  const { code, stderr } = await run(["enroll", ...at, "--instance-id", "My Server"])
  expect(code).toBe(1)
  expect(stderr).toContain("--instance-id")
  expect(stderr).not.toContain("sent an answer")
})

test("an empty --token, such as that of an unset variable, is an error and not another way to enroll", async () => {
  const { run, at } = await server()
  const { code, stdout } = await run(["enroll", ...at, "--token", ""])
  expect(stdout).not.toContain("Public key")
  expect(code).toBe(1)
})

test("names in hortusd.json that don't work with a relay are refused before the key for the relay's configuration is printed", async () => {
  const { run, at } = await server("apps.demo.hortus.me")
  const { code, stdout, stderr } = await run(["enroll", ...at])
  expect(stdout).not.toContain("Public key")
  expect(code).toBe(1)
  expect(stderr).toContain("need separate names")
  expect(stderr).not.toContain("The relay gave this server names")
})

test("hortus relay status says why there is no certificate and when hortus tries again", async () => {
  const { ctx, relay, run } = await server()
  const names = { instanceId: "demo", consoleHost: "demo.hortus.me", webBaseDomain: "demo.hortus.app" }
  editConfig(ctx, (config) => void Object.assign(config.relay, { enabled: true, endpoint: relay.endpoint }))
  completeEnrollment(ctx, beginEnrollment(ctx, relay.endpoint, null), { ...names, policy: {} })
  const now = new Date()
  const retry = new Date(now.getTime() + 40 * 60_000)
  ctx.db.run(
    "INSERT INTO relay_acme_orders (name, directory_url, started, failures, retry_at, error) VALUES (?, ?, ?, 4, ?, 'dns-01_failed')",
    names.consoleHost,
    ctx.config.relay.acme.directory_url,
    now.toISOString(),
    retry.toISOString(),
  )
  const { stdout } = await run(["status"])
  expect(stdout).toContain(certificateErrorText("dns-01_failed").slice(0, -1))
  expect(stdout).toContain(retry.toISOString().slice(11, 16))
})
