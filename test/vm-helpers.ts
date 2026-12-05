import { accessSync, constants, mkdirSync } from "node:fs"
import { createServer, type RequestListener } from "node:http"
import type { AddressInfo } from "node:net"
import { join, resolve } from "node:path"
import dnsPacket from "dns-packet"
import { afterEach } from "vitest"

import type { Ctx } from "../src/daemon/context.ts"
import type { DnsTransport } from "../src/daemon/net/dns.ts"
import { imageProblem } from "../src/daemon/vm/image.ts"
import { testContext } from "./helpers.ts"

export const IMAGE = process.env.HORTUS_TEST_IMAGE ?? resolve(import.meta.dirname, "../.tmp/vmhome/images/current")
export const SITE_IP = "151.101.1.1"

export function vmsUsable(): boolean {
  try {
    accessSync("/dev/kvm", constants.R_OK | constants.W_OK)
  } catch {
    return false
  }
  return imageProblem(IMAGE) === null
}

const closers: (() => void)[] = []
afterEach(() => {
  for (const close of closers.splice(0)) close()
})

export const cleanup = (close: () => void) => void closers.push(close)

export function vmContext(): { ctx: Ctx; share: string } {
  const ctx = testContext()
  ctx.config.vm.image_dir = IMAGE
  ctx.config.vm.mem_mb = 1024
  ctx.config.vm.scratch_mb = 1024
  ctx.config.workspaces.min_free_disk_mb = 0
  const share = join(ctx.paths.home, "ws")
  for (const dir of ["workspace", "cache", "uploads"]) mkdirSync(join(share, dir), { recursive: true })
  return { ctx, share }
}

export async function serveSite(ctx: Ctx, handler: RequestListener): Promise<void> {
  const server = createServer(handler)
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done))
  cleanup(() => {
    server.closeAllConnections()
    server.close()
  })
  const transport: DnsTransport = async (_resolver, query) => {
    const request = dnsPacket.decode(query)
    const { name, type } = request.questions![0]!
    const answers = type === "A" && name === "site.test" ? [{ type: "A" as const, name, ttl: 60, data: SITE_IP }] : []
    return dnsPacket.encode({ type: "response", id: request.id, questions: request.questions, answers })
  }
  ctx.runtime.egressOverrides = { transport, route: () => ({ host: "127.0.0.1", port: (server.address() as AddressInfo).port }) }
}
