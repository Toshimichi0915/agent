import { spawn } from "node:child_process"
import { existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { text } from "node:stream/consumers"
import { onTestFinished } from "vitest"

import { serveCli } from "../src/daemon/cli-server.ts"
import { editConfig, type ConfigChange } from "../src/daemon/config.ts"
import { testContext } from "./helpers.ts"
import { APPS, CONSOLE, startClient, startRelay, until } from "./relay-helpers.ts"

const CLI = join(import.meta.dirname, "../src/cli/main.ts")

export type Printed = { code: number | null; stdout: string; stderr: string }

export function startHortus(args: string[], env: Record<string, string | undefined>) {
  const child = spawn(process.execPath, [CLI, ...args], { env: { ...process.env, ...env } })
  const closed = new Promise<number | null>((resolve) => child.once("close", resolve))
  onTestFinished(async () => {
    child.kill("SIGKILL")
    await closed
  })
  return { child, closed }
}

export async function hortus(args: string[], env: Record<string, string | undefined>, input = ""): Promise<Printed> {
  const { child, closed } = startHortus(args, env)
  child.stdin.end(input)
  const [stdout, stderr, code] = await Promise.all([text(child.stdout), text(child.stderr), closed])
  return { code, stdout, stderr }
}

export const RELAY_TOKEN = "hrp-example-token-000102030405060708090a0b0c0d0e0f"
export const BEHIND_RELAY: ConfigChange = ({ console, web }) => {
  console.base_url = `https://${CONSOLE}`
  web.base_domain = APPS
}

export async function serverWithRelay(change: ConfigChange = () => {}) {
  const relay = await startRelay()
  relay.tokens = [RELAY_TOKEN]
  relay.login.interval_s = 1
  const ctx = testContext()
  editConfig(ctx, (config) => {
    config.relay.acme.directory_url = "https://localhost:1/directory"
    change(config)
  })
  const bundle = join(ctx.paths.home, "relay-ca.pem")
  writeFileSync(bundle, relay.ca)
  const client = startClient(ctx)
  const socket = serveCli(ctx)
  onTestFinished(() => new Promise((resolve) => void socket.close(() => resolve())))
  await until(() => existsSync(ctx.paths.cliSock))
  const run = (args: string[], input?: string) => hortus(["relay", ...args], { HORTUS_HOME: ctx.paths.home }, input)
  const at = ["--endpoint", relay.endpoint, "--ca", bundle]
  const withToken = (answers = "y\ny\n", options: string[] = []) => run(["enroll", ...at, "--token", ...options], `${RELAY_TOKEN}\n${answers}`)
  return { ctx, relay, client, bundle, run, at, withToken }
}
