import { connect, createServer, type AddressInfo } from "node:net"
import { duplexPair } from "node:stream"

import type { Ctx } from "../src/daemon/context.ts"
import type { Vm, VmSpec } from "../src/daemon/vm/vm.ts"
import { bridgeVnc } from "../src/exec/login.ts"
import type { Port } from "../src/exec/port.ts"
import { cleanup } from "./vm-helpers.ts"

export const BANNER = "RFB 003.008\n"

export type FakeLoginVm = { spec: VmSpec; destroyed: boolean; calls: { method: string; params: unknown }[]; screens: number; exit(): void }

export const portOf = (stream: { on(event: "data", listener: (chunk: Buffer) => void): unknown; write(data: Buffer): unknown }): Port => ({
  onData: (listener) => void stream.on("data", listener),
  write: (data) => Promise.resolve().then(() => void stream.write(data)),
})

export async function fakeScreen(onConnection: () => void = () => {}): Promise<number> {
  const server = createServer((socket) => {
    onConnection()
    cleanup(() => socket.destroy())
    socket.on("error", () => {})
    socket.on("data", (data) => socket.write(Buffer.concat([Buffer.from("echo:"), data])))
    socket.write(BANNER)
  })
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  cleanup(() => server.close())
  return (server.address() as AddressInfo).port
}

export function fakeLoginVms(ctx: Ctx, storageState: () => unknown = () => ({ cookies: [], origins: [] })): FakeLoginVm[] {
  const booted: FakeLoginVm[] = []
  ctx.bootVm = async (spec) => {
    let exit = () => {}
    const exited = new Promise<void>((resolve) => (exit = resolve))
    const record: FakeLoginVm = { spec, destroyed: false, calls: [], screens: 0, exit }
    booted.push(record)
    const [host, guest] = duplexPair()
    const screen = await fakeScreen(() => record.screens++)
    const expectMarker = bridgeVnc(portOf(guest), () => connect(screen, "127.0.0.1"))
    const call = async (method: string, params: { marker: string }) => {
      record.calls.push({ method, params })
      if (record.destroyed) throw new Error("the VM is gone")
      if (method === "vnc_connect") expectMarker(params.marker)
      return method === "storage_state" ? storageState() : { ok: true }
    }
    return { id: `vm_${booted.length}`, kind: spec.kind, vnc: host, exited, exec: { call }, destroy: () => (record.destroyed = true) } as unknown as Vm
  }
  return booted
}
