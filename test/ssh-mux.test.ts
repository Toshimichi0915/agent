import { duplexPair } from "node:stream"
import { expect, test } from "vitest"

import { MAX_CHANNELS, ShellMux, windowFor } from "../src/daemon/ssh/mux.ts"
import { encodeFrame, FIRST_GUEST_ID, FRAME, FrameReader, GUEST_WINDOW, u32 } from "../src/shared/ssh-mux.ts"
import { run, sshWorld } from "./ssh-helpers.ts"

function hostile() {
  const [host, guest] = duplexPair()
  const violations: string[] = []
  const mux = new ShellMux(host, (reason) => violations.push(reason))
  const reader = new FrameReader()
  const received: { type: number; id: number; payload: Buffer }[] = []
  guest.on("data", (chunk: Buffer) => received.push(...reader.push(chunk)))
  return { mux, guest, violations, received }
}

const tick = () => new Promise((resolve) => setImmediate(resolve))

test("each channel's window shrinks as more channels open, keeping the total bounded", () => {
  expect(windowFor(1)).toBe(256 * 1024)
  expect(windowFor(MAX_CHANNELS)).toBe(64 * 1024)
  expect(windowFor(100_000)).toBe(32 * 1024)
})

test("a sandbox that sends more than its window allows is stopped", async () => {
  const { mux, guest, violations } = hostile()
  const opened = mux.open({ kind: "exec", conn: 1, command: "true" })
  guest.write(encodeFrame(FRAME.OPEN_OK, 1))
  ;(await opened).attach({ data: () => {}, eof: () => {}, exit: () => {}, close: () => {} })
  for (let sent = 0; sent <= windowFor(1); sent += 64 * 1024) guest.write(encodeFrame(FRAME.DATA, 1, Buffer.alloc(64 * 1024)))
  await tick()
  expect(violations).toEqual([expect.stringContaining("more data than its window allows")])
})

test("a sandbox that closes a channel before answering its open request is stopped, so the open does not hang", async () => {
  const { mux, guest, violations } = hostile()
  const opened = mux.open({ kind: "exec", conn: 1, command: "true" })
  guest.write(encodeFrame(FRAME.CLOSE, 1))
  await expect(opened).rejects.toThrow()
  expect(violations).toEqual([expect.stringContaining("channel 1")])
})

test("a malformed frame from the sandbox stops it", async () => {
  const { guest, violations } = hostile()
  guest.write(Buffer.from([99, 0, 0, 0, 1, 0, 0, 0, 0]))
  await tick()
  expect(violations).toEqual(["unknown frame type 99"])
})

test("a sandbox can't send frames only hortusd may send, or claim channels hortusd never opened", async () => {
  for (const frame of [encodeFrame(FRAME.OPEN, 5, {}), encodeFrame(FRAME.DATA, 7, Buffer.from("x")), encodeFrame(FRAME.AGENT_OPEN, 3, u32(1))]) {
    const { guest, violations } = hostile()
    guest.write(frame)
    await tick()
    expect(violations).toHaveLength(1)
  }
})

test("the host only sends a sandbox as much as the sandbox said it can take", async () => {
  const { mux, guest, received } = hostile()
  const opened = mux.open({ kind: "exec", conn: 1, command: "cat" })
  guest.write(encodeFrame(FRAME.OPEN_OK, 1))
  const channel = await opened
  expect(channel.send(Buffer.alloc(GUEST_WINDOW + 1000))).toBe(false)
  await tick()
  const sent = () => received.filter((f) => f.type === FRAME.DATA).reduce((sum, f) => sum + f.payload.length, 0)
  expect(sent()).toBe(GUEST_WINDOW)
  guest.write(encodeFrame(FRAME.WINDOW_ADJUST, 1, u32(1000)))
  await tick()
  expect(sent()).toBe(GUEST_WINDOW + 1000)
})

test("a sandbox can't open agent channels on a connection that didn't ask for agent forwarding", async () => {
  const w = await sshWorld()
  const ssh = await w.connect(w.keys.bob, w.teamWs)
  await run(ssh, "true")
  const connId = [...w.ctx.runtime.shells.values()][0]!.conns.keys().next().value!
  const reader = new FrameReader()
  const replies: number[] = []
  w.vms[0]!.guest.on("data", (chunk: Buffer) =>
    replies.push(
      ...reader
        .push(chunk)
        .filter((f) => f.id === FIRST_GUEST_ID + 99)
        .map((f) => f.type),
    ),
  )
  w.vms[0]!.guest.write(encodeFrame(FRAME.AGENT_OPEN, FIRST_GUEST_ID + 99, u32(connId)))
  await expect.poll(() => replies).toEqual([FRAME.OPEN_FAIL])
  expect(w.vms[0]!.destroyed).toBe(false)
})
