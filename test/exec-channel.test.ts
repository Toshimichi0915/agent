import { duplexPair } from "node:stream"
import { setTimeout as sleep } from "node:timers/promises"
import { expect, test } from "vitest"

import { ExecChannel } from "../src/daemon/vm/channel.ts"

test("a malformed line from a hostile guest does not throw out of the stream handler (an uncaught exception kills hortusd)", () => {
  const [host] = duplexPair()
  new ExecChannel(host)
  expect(() => host.emit("data", Buffer.from("this is not json\n"))).not.toThrow()
  expect(() => host.emit("data", Buffer.from("null\n"))).not.toThrow()
})

test("a guest that never sends a newline cannot grow the daemon's line buffer without bound", async () => {
  const [host] = duplexPair()
  const channel = new ExecChannel(host)
  const chunk = Buffer.alloc(16 * 1024 * 1024, 0x61)
  for (let i = 0; i < 8; i++) host.emit("data", chunk)
  const outcome = await Promise.race([
    channel.call("bash", { command: "true" }).then(
      () => "answered",
      () => "closed",
    ),
    sleep(200).then(() => "still open"),
  ])
  expect(outcome).toBe("closed")
})
