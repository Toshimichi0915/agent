import { expect, test } from "vitest"

import { run, sshWorld } from "./ssh-helpers.ts"

test("a command too long for the sandbox is refused with a plain explanation and does not use up the sandbox's channels", async () => {
  const w = await sshWorld()
  const ssh = await w.connect(w.keys.bob, w.teamWs)
  expect((await run(ssh, "echo ready")).stdout).toBe("ready\n")
  const long = `true ${"\x01".repeat(12_000)}`
  const refused = await run(ssh, long)
  expect(refused.code).toBe(1)
  const shell = [...w.ctx.runtime.shells.values()][0]!
  expect(shell.mux!.size).toBe(0)
  expect(refused.stderr).not.toMatch(/frame payload/)
})
