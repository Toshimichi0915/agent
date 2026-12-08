import { readdirSync } from "node:fs"
import { expect, test } from "vitest"

import { workspaceHomes } from "../src/daemon/ssh/shells.ts"
import { client } from "./client.ts"
import { closed, run, sshWorld } from "./ssh-helpers.ts"

test("resetting a home folder its owner made unreadable still removes it from disk", async () => {
  const w = await sshWorld()
  const ssh = await w.connect(w.keys.bob, w.teamWs)
  await run(ssh, "head -c 1048576 /dev/zero > ~/big && chmod 000 ~")
  const gone = closed(ssh)
  expect((await client(w.ctx, w.bob)("POST", `/api/workspaces/${w.teamWs}/shell/home/reset?disconnect=true`, {})).status).toBe(200)
  await gone
  const homes = workspaceHomes(w.ctx, w.teamWs)
  await expect.poll(() => readdirSync(homes), { timeout: 3000 }).toEqual([])
})
