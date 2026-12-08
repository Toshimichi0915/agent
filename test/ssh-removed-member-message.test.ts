import { expect, test } from "vitest"

import { removeGroupMember } from "../src/daemon/core/groups.ts"
import { SAY } from "../src/daemon/ssh/shells.ts"
import { closed, sshWorld } from "./ssh-helpers.ts"

test("someone removed from a workspace while connected is told they lost access, not to check the SSH user name", async () => {
  const w = await sshWorld()
  const ssh = await w.connect(w.keys.bob, w.teamWs)
  const stderr = await new Promise<string>((resolve, reject) =>
    ssh.exec("echo ready; sleep 30", (error, stream) => {
      if (error) return reject(error)
      let text = ""
      stream.stderr.on("data", (chunk: Buffer) => (text += chunk))
      stream.on("data", () => removeGroupMember(w.ctx, w.root, w.team, w.bob.id))
      stream.on("close", () => resolve(text))
    }),
  )
  await closed(ssh)
  expect(stderr).not.toContain(SAY.noAccess)
  expect(stderr).toMatch(/removed|no longer/i)
})
