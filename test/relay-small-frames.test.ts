import { setFlagsFromString } from "node:v8"
import { runInNewContext } from "node:vm"
import { expect, test } from "vitest"
import type { WebSocket } from "ws"

import { Tunnel, type RelayStream } from "../src/daemon/relay/tunnel.ts"

const MIB = 1024 * 1024
const WINDOW = 32 * 1024

test("data that arrives a byte at a time and waits for its consumer takes no more than a few times its size in memory", async () => {
  setFlagsFromString("--expose-gc")
  const collect = runInNewContext("gc") as () => void
  const streams: RelayStream[] = []
  const tunnel = new Tunnel({ send: () => {} } as unknown as WebSocket, 512, (stream) => void streams.push(stream))
  const ids = [1, 3, 5, 7, 9, 11, 13, 15]
  for (const stream of ids) {
    tunnel.receive({ type: "STREAM_OPEN", stream, prelude: { purpose: "CONSOLE_HTTP", name: "demo.hortus.me", address: "203.0.113.7", port: 1 } })
  }
  const memory = () => {
    collect()
    const { heapUsed, external } = process.memoryUsage()
    return heapUsed + external
  }
  const before = memory()
  const data = Buffer.from("x")
  for (let i = 0; i < WINDOW; i++) for (const stream of ids) tunnel.receive({ type: "DATA", stream, data })
  const used = memory() - before

  for (const stream of ids) tunnel.receive({ type: "EOF", stream })
  const sizes = await Promise.all(streams.map(async (stream) => Buffer.concat(await stream.toArray()).length))
  expect(sizes).toEqual(ids.map(() => WINDOW))
  expect(used / MIB).toBeLessThan(5)
})
