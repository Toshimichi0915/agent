import { expect, test } from "vitest"

import { removeSshKey } from "../src/daemon/ssh/keys.ts"
import { SAY } from "../src/daemon/ssh/shells.ts"
import { addKey, closed, run, sshWorld } from "./ssh-helpers.ts"

test("a connection closed because a key used earlier in its sandbox was deleted is not told that its own key was deleted", async () => {
  const w = await sshWorld()
  const laptop = addKey(w.ctx, w.bob, "old laptop")
  const fromLaptop = await w.connect(laptop, w.teamWs)
  await run(fromLaptop, "true")
  fromLaptop.end()
  await closed(fromLaptop)
  await expect.poll(() => [...w.ctx.runtime.shells.values()][0]?.conns.size).toBe(0)

  const fromDesktop = await w.connect(w.keys.bob, w.teamWs)
  const stderr = await new Promise<string>((resolve, reject) =>
    fromDesktop.exec("echo ready; sleep 30", (error, stream) => {
      if (error) return reject(error)
      let text = ""
      stream.stderr.on("data", (chunk: Buffer) => (text += chunk))
      stream.once("data", () => removeSshKey(w.ctx, w.bob, laptop.id))
      stream.on("close", () => resolve(text))
    }),
  )
  expect(w.vms[0]!.destroyed).toBe(true)
  expect(stderr).toContain(SAY.keyDeleted)
  expect(stderr).not.toContain("The SSH key used for this connection was deleted")
})
