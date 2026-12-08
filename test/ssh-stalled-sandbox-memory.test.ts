import { duplexPair } from "node:stream"
import { expect, test } from "vitest"

import { ShellMux } from "../src/daemon/ssh/mux.ts"
import { encodeFrame, FRAME } from "../src/shared/ssh-mux.ts"

test("hortusd's memory stays bounded when an SSH client keeps resizing its terminal while the sandbox has stopped reading", async () => {
  const [host, guest] = duplexPair()
  guest.pause()
  const mux = new ShellMux(host, () => {})
  const opened = mux.open({ kind: "shell", conn: 1, pty: { term: "xterm", cols: 80, rows: 24 } })
  guest.write(encodeFrame(FRAME.OPEN_OK, 1))
  const channel = await opened
  for (let i = 0; i < 200_000; i++) channel.resize(80 + (i % 50), 24)
  await new Promise((resolve) => setImmediate(resolve))
  expect(host.writableLength + guest.readableLength).toBeLessThan(1024 * 1024)
})
