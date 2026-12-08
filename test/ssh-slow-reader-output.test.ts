import { mkdirSync } from "node:fs"
import { join } from "node:path"
import { duplexPair } from "node:stream"
import { expect, test } from "vitest"

import { serveShell } from "../src/exec/shell.ts"
import { encodeFrame, FRAME, FrameReader, u32, type OpenRequest } from "../src/shared/ssh-mux.ts"
import { testContext } from "./helpers.ts"
import { portOf } from "./login-helpers.ts"
import { SFTP_SERVER } from "./ssh-helpers.ts"

async function readSlowly(request: Omit<OpenRequest, "conn" | "window">, window: number): Promise<{ received: number; exit: string }> {
  const ctx = testContext()
  const dir = join(ctx.paths.home, "guest")
  mkdirSync(dir, { recursive: true })
  const [host, guest] = duplexPair()
  const shell = serveShell(portOf(guest), { cwd: dir, sftpServer: SFTP_SERVER, agentDir: join(dir, "agent"), env: { PATH: process.env.PATH } })
  let received = 0
  let exit = ""
  let closed = false
  const reader = new FrameReader()
  host.on("data", (chunk: Buffer) => {
    for (const frame of reader.push(chunk)) {
      if (frame.type === FRAME.DATA) received += frame.payload.length
      if (frame.type === FRAME.EXIT_STATUS) exit = frame.payload.toString()
      if (frame.type === FRAME.CLOSE) closed = true
    }
  })
  host.write(encodeFrame(FRAME.OPEN, 1, { ...request, conn: 1, window }))
  while (!closed) {
    await new Promise((resolve) => setTimeout(resolve, 300))
    host.write(encodeFrame(FRAME.WINDOW_ADJUST, 1, u32(window)))
  }
  shell.stop()
  return { received, exit }
}

test("a command's whole output reaches a client that is slow to take it, even when the command exits before the client has caught up", async () => {
  const size = 512 * 1024
  expect(await readSlowly({ kind: "exec", command: `head -c ${size} /dev/zero` }, 64 * 1024)).toEqual({ received: size, exit: JSON.stringify({ code: 0 }) })
}, 30_000)

test("a command run in a terminal also delivers its whole output to a slow client", async () => {
  const size = 128 * 1024
  expect(await readSlowly({ kind: "exec", command: `head -c ${size} /dev/zero`, pty: { term: "xterm", cols: 80, rows: 24 } }, 8 * 1024)).toEqual({
    received: size,
    exit: JSON.stringify({ code: 0 }),
  })
}, 30_000)
