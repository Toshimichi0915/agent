import { connect } from "node:net"
import { duplexPair } from "node:stream"
import { setTimeout as sleep } from "node:timers/promises"
import { expect, test } from "vitest"

import type { Vm } from "../src/daemon/vm/vm.ts"
import { connectVnc } from "../src/daemon/vm/vnc.ts"
import { bridgeVnc } from "../src/exec/login.ts"
import { BANNER, fakeScreen, portOf } from "./login-helpers.ts"

async function wired() {
  const [host, guest] = duplexPair()
  const state = { screens: 0 }
  const screen = await fakeScreen(() => state.screens++)
  const expectMarker = bridgeVnc(portOf(guest), () => connect(screen, "127.0.0.1"))
  const markers: string[] = []
  const vm = {
    vnc: host,
    exec: {
      call: async (_method: string, params: { marker: string }) => {
        markers.push(params.marker)
        expectMarker(params.marker)
        return { ok: true }
      },
    },
  } as unknown as Vm
  const session = async () => {
    const received: Buffer[] = []
    const link = await connectVnc(vm, (chunk, sent) => {
      received.push(chunk)
      sent()
    })
    return { link, text: () => Buffer.concat(received).toString() }
  }
  return { host, guest, session, state, markers }
}

async function until(check: () => boolean): Promise<void> {
  for (const deadline = Date.now() + 5000; !check(); await sleep(5)) if (Date.now() > deadline) throw new Error("timed out")
}

test("every connection starts with a fresh RFB handshake and carries bytes both ways", async () => {
  const { session, state } = await wired()
  const first = await session()
  await until(() => first.text() === BANNER)
  first.link.write(Buffer.from("one"))
  await until(() => first.text() === `${BANNER}echo:one`)
  first.link.close()

  const second = await session()
  await until(() => second.text().length >= BANNER.length)
  second.link.write(Buffer.from("two"))
  await until(() => second.text() === `${BANNER}echo:two`)
  expect(first.text()).toBe(`${BANNER}echo:one`)
  expect(state.screens).toBe(2)
})

test("bytes still in flight from the previous viewer never reach the next one", async () => {
  const { host, guest, session, markers } = await wired()
  const first = await session()
  await until(() => first.text() === BANNER)
  first.link.close()
  guest.write(Buffer.from("late screen update from the old session"))
  host.write(Buffer.from("late key press from the old viewer"))

  const second = await session()
  await until(() => second.text().length >= BANNER.length)
  second.link.write(Buffer.from("fresh"))
  await until(() => second.text().includes("fresh"))
  expect(second.text()).toBe(`${BANNER}echo:fresh`)
  expect(markers).toHaveLength(2)
  expect(markers[0]).toMatch(/^[0-9a-f]{32}$/)
  expect(markers[1]).not.toBe(markers[0])
})

test("a viewer that connects while another is still connecting ends up with the only clean stream", async () => {
  const { session } = await wired()
  const [abandoned, current] = await Promise.all([session(), session()])
  abandoned.link.close()
  await until(() => current.text().length >= BANNER.length)
  current.link.write(Buffer.from("x"))
  await until(() => current.text().endsWith("echo:x"))
  expect(current.text()).toBe(`${BANNER}echo:x`)
})

test("a closed link refuses writes, and a guest that stops reading is not buffered without bound", async () => {
  const { host, session } = await wired()
  const { link } = await session()
  host.cork()
  expect(link.write(Buffer.alloc(1024 * 1024 + 1))).toBe(true)
  expect(link.write(Buffer.from("more"))).toBe(false)
  host.uncork()
  link.close()
  expect(link.write(Buffer.from("x"))).toBe(false)
})

test("a VM without a screen and a guest that refuses the handshake fail cleanly", async () => {
  await expect(connectVnc({ vnc: null, exec: {} } as unknown as Vm, () => {})).rejects.toThrow("no screen")
  const [host] = duplexPair()
  const vm = { vnc: host, exec: { call: async () => Promise.reject(new Error("Unknown method vnc_connect")) } } as unknown as Vm
  await expect(connectVnc(vm, () => {})).rejects.toThrow("Unknown method vnc_connect")
  expect(host.listenerCount("data")).toBe(0)
})
