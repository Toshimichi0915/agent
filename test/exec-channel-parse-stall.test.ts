import { duplexPair } from "node:stream"
import { expect, test } from "vitest"

import { ExecChannel } from "../src/daemon/vm/channel.ts"
import { EXEC_PROTOCOL } from "../src/shared/exec.ts"

// The exec channel accepts any JSON line up to 32 MiB from a guest it treats as hostile, and
// parses it with JSON.parse on hortusd's only thread. A line that is all tiny values, such as
// [{},{},{},...], is well under the limit yet takes seconds to parse and several hundred MB of
// heap, during which every VM's network stack, the Console and the scheduler stand still. A guest
// can send such lines back to back (they need no pending call id), so it can keep the whole
// daemon frozen for as long as its VM lives.
test("one line from a hostile guest cannot freeze hortusd's event loop for seconds", { timeout: 60_000 }, async () => {
  const [host, guest] = duplexPair()
  const channel = new ExecChannel(host)
  guest.write(JSON.stringify({ event: "ready", kind: "execution", protocol: EXEC_PROTOCOL }) + "\n")
  await channel.ready

  const units = Math.floor((32 * 1024 * 1024 - 64) / 3)
  const line = Buffer.from(`[${"{},".repeat(units - 1)}{}]\n`)

  let longest = 0
  let last = performance.now()
  const ticker = setInterval(() => {
    const now = performance.now()
    longest = Math.max(longest, now - last)
    last = now
  }, 5)
  guest.write(line)
  await new Promise((resolve) => setTimeout(resolve, 4000))
  clearInterval(ticker)
  channel.close()

  expect(longest).toBeLessThan(1000)
})
