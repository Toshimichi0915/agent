import { expect, test } from "vitest"

import type { Session } from "../src/shared/model.ts"
import { engineWorld, say, use } from "./engine-helpers.ts"

test("a stopped session no longer reports a run in progress while the sandbox is still finishing the last command", async () => {
  let release = () => {}
  let begun = () => {}
  const running = new Promise<void>((resolve) => (begun = resolve))
  const hang = async () => {
    begun()
    await new Promise<void>((resolve) => (release = resolve))
    return { exitCode: 0, signal: null, timedOut: false, output: "done", omittedBytes: 0 }
  }
  const w = engineWorld([use(["Bash", { command: "sleep 600" }]), say("done")], { bash: hang })
  const { id } = await w.api.json<{ id: string }>("POST", `/api/workspaces/${w.teamWs}/sessions`, { text: "wait", entryMode: "direct_execution" })
  await running

  await w.api.json("POST", `/api/sessions/${id}/interrupt`)
  const session = (await w.detail(id)).session as Session
  release()
  await w.idle()

  expect(session.status).toBe("waiting")
  expect(session.runStarted).toBeNull()
})
