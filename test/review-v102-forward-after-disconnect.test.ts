import { createServer, type AddressInfo, type Socket } from "node:net"
import { expect, test } from "vitest"

import { closed, run, sshWorld } from "./ssh-helpers.ts"
import { cleanup } from "./vm-helpers.ts"

test("a port forward asked for by a connection that closes while the sandbox starts does not stay open inside the sandbox", async () => {
  const w = await sshWorld()
  const boot = w.ctx.bootVm
  let release = () => {}
  const booting = new Promise<void>((resolve) => (release = resolve))
  w.ctx.bootVm = async (spec) => {
    await booting
    return boot(spec)
  }
  const accepted: Socket[] = []
  const server = createServer((socket) => accepted.push(socket))
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  cleanup(() => server.close())
  const port = (server.address() as AddressInfo).port

  const staying = await w.connect(w.keys.bob, w.teamWs)
  const leaving = await w.connect(w.keys.bob, w.teamWs)
  leaving.forwardOut("127.0.0.1", 0, "localhost", port, () => {})
  await new Promise((resolve) => setTimeout(resolve, 200))
  const gone = closed(leaving)
  leaving.end()
  await gone
  release()
  expect((await run(staying, "echo ready")).stdout).toBe("ready\n")
  await new Promise((resolve) => setTimeout(resolve, 500))

  const shell = [...w.ctx.runtime.shells.values()][0]!
  expect(accepted.length).toBe(1)
  expect(accepted.every((socket) => socket.destroyed || socket.readableEnded)).toBe(true)
  expect(shell.mux!.size).toBe(0)
})
