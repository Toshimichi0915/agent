import { createServer, type AddressInfo } from "node:net"
import { join } from "node:path"
import { duplexPair } from "node:stream"
import { setTimeout as sleep } from "node:timers/promises"
import { expect, test } from "vitest"

import { ShellMux, type MuxChannel } from "../src/daemon/ssh/mux.ts"
import { serveShell } from "../src/exec/shell.ts"
import { testContext } from "./helpers.ts"
import { portOf } from "./login-helpers.ts"
import { cleanup } from "./vm-helpers.ts"
import { until } from "./web-helpers.ts"

const WINDOW = 256 * 1024
const MORE_THAN_THE_WINDOW = WINDOW + 4096

function sandboxMux(): ShellMux {
  const { paths } = testContext()
  const [host, guest] = duplexPair()
  const shell = serveShell(portOf(guest), { cwd: "/", sftpServer: "", agentDir: join(paths.home, "agent"), env: { PATH: process.env.PATH } })
  cleanup(() => (shell.stop(), host.destroy()))
  return new ShellMux(host, () => {})
}

async function leaveWithoutReading(mux: ShellMux, channel: MuxChannel): Promise<void> {
  let received = 0
  channel.attach({ data: (chunk) => (received += chunk.length), eof: () => {}, exit: () => {}, close: () => {} })
  await until(() => received === WINDOW, "a full window")
  await sleep(200)
  channel.close()
  await until(() => mux.size === 0, "the sandbox to release the connection", 2000)
}

test("a visitor who leaves before reading the rest of a finished answer frees the connection's place", async () => {
  const app = createServer((socket) => void socket.on("error", () => {}).end(Buffer.alloc(MORE_THAN_THE_WINDOW)))
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve))
  cleanup(() => app.close())
  const mux = sandboxMux()
  await leaveWithoutReading(mux, await mux.open({ kind: "tcp", conn: 1, port: (app.address() as AddressInfo).port }))
  expect(mux.size).toBe(0)
})

test("someone who leaves before reading everything a finished command wrote frees the command's place", async () => {
  const mux = sandboxMux()
  await leaveWithoutReading(mux, await mux.open({ kind: "exec", conn: 1, command: `head -c ${MORE_THAN_THE_WINDOW} /dev/zero` }))
  expect(mux.size).toBe(0)
})
