import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterAll, afterEach, beforeEach, expect, vi } from "vitest"

import type { Ctx } from "../src/daemon/context.ts"
import { RelayClient } from "../src/daemon/relay/client.ts"
import { openConnection, type ConnectionOptions, type RelayConnection, type RelayMessage } from "../src/daemon/relay/connection.ts"
import { CAPABILITIES } from "../src/daemon/relay/messages.ts"
import { beginEnrollment, completeEnrollment } from "../src/daemon/relay/store.ts"
import type { RelayStream } from "../src/daemon/relay/tunnel.ts"
import { createFakeCa } from "./fake-ca.ts"
import { startFakeRelay, type FakeRelay } from "./fake-relay.ts"
import { testContext } from "./helpers.ts"

export const CONSOLE = "demo.hortus.me"
export const APPS = "demo.hortus.app"

const ca = createFakeCa()
const relays: FakeRelay[] = []
const clients: RelayClient[] = []
const PROXY_VARIABLES = ["https_proxy", "HTTPS_PROXY", "all_proxy", "ALL_PROXY", "no_proxy", "NO_PROXY"]

export const nothingLeft = (kinds: RegExp) => !process.getActiveResourcesInfo().some((kind) => kinds.test(kind))

beforeEach(async ({ onTestFinished }) => {
  onTestFinished(() => until(() => nothingLeft(/^(TCP|TLS|GetAddrInfo)/), "sockets were left behind"))
  for (const name of PROXY_VARIABLES) vi.stubEnv(name, undefined)
  await ca
})

afterEach(async () => {
  try {
    for (const client of clients.splice(0)) await client.stop()
    for (const relay of relays.splice(0)) await relay.stop()
    if (vi.isFakeTimers()) await until(() => vi.getTimerCount() === 0, "timers were left behind")
  } finally {
    vi.useRealTimers()
    vi.unstubAllEnvs()
  }
})

afterAll(() => until(() => nothingLeft(/^Timeout/), "timers were left behind"))

export async function until(condition: () => unknown, what = "the condition was never met"): Promise<void> {
  const deadline = process.hrtime.bigint() + 5_000_000_000n
  while (!condition()) {
    if (process.hrtime.bigint() > deadline) throw new Error(what)
    await new Promise((resolve) => setImmediate(resolve))
  }
}

export const useFakeTime = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] })
export const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms)

export async function startRelay(): Promise<FakeRelay> {
  const relay = await startFakeRelay(await ca)
  relays.push(relay)
  return relay
}

export function startClient(ctx: Ctx): RelayClient {
  const client = new RelayClient(
    ctx,
    () => {},
    () => {},
  )
  clients.push(client)
  ctx.runtime.relay = client
  client.settingsChanged()
  return client
}

export async function relayWorld() {
  const ctx = testContext()
  const relay = await startRelay()
  const bundle = join(ctx.paths.home, "relay-ca.pem")
  writeFileSync(bundle, relay.ca)
  Object.assign(ctx.config.relay, { enabled: true, endpoint: relay.endpoint, ca_bundle: bundle })
  ctx.config.console.base_url = `https://${CONSOLE}`
  ctx.config.web.base_domain = APPS
  const names = { instanceId: "demo", consoleHost: CONSOLE, webBaseDomain: APPS }
  const publicKey = beginEnrollment(ctx, relay.endpoint, null)
  completeEnrollment(ctx, publicKey, { ...names, policy: {} })
  relay.instances = [{ id: names.instanceId, publicKey, consoleHost: names.consoleHost, webBaseDomain: names.webBaseDomain }]
  const streams: RelayStream[] = []
  const messages: RelayMessage[] = []
  const attempt = (options: Partial<ConnectionOptions> = {}) =>
    openConnection(ctx, {
      capabilities: [...CAPABILITIES],
      replacing: null,
      signal: new AbortController().signal,
      onStream: (stream) => void streams.push(stream),
      onMessage: (message) => void messages.push(message),
      onProven: () => {},
      onFirstRtt: () => {},
      ...options,
    })
  let revision = 0
  const connect = async (options: Partial<ConnectionOptions> = {}) => {
    const connection = await attempt(options)
    connection.syncRoutes(routes(++revision))
    await until(() => relay.active?.hello?.conn_id === connection.connId)
    return { connection, peer: relay.active! }
  }
  return { ctx, relay, streams, messages, attempt, connect }
}

export const routes = (revision: number) => ({ revision, console: { host: "demo.hortus.me", ssh_enabled: true }, web_sites: [] })

export async function causeOf(attempt: Promise<RelayConnection>) {
  const error = await attempt.then(
    () => {
      throw new Error("the connection was set up")
    },
    (failure: Error) => failure,
  )
  expect(error).toMatchObject({ name: "Error", cause: { message: expect.any(String) } })
  return (error as { cause?: unknown }).cause as { kind: string; message: string; code?: string }
}
