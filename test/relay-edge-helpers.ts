import { createServer, type AddressInfo, type Socket } from "node:net"

import type { Ctx } from "../src/daemon/context.ts"
import type { WebSiteInput } from "../src/shared/api.ts"
import type { FakeStream } from "./fake-relay.ts"
import { APPS, until } from "./relay-helpers.ts"
import { VISITOR, visitorWorld } from "./relay-visitors.ts"
import { cleanup } from "./vm-helpers.ts"
import { fakeWebVms, hostedSite, siteInput } from "./web-helpers.ts"

export const BLOG = `blog.${APPS}`

export const head = (line: string, fields: string[] = [], host = BLOG) =>
  [`${line} HTTP/1.1`, ...(host ? [`Host: ${host}`] : []), "Connection: close", ...fields, "", ""].join("\r\n")
export const GET = head("GET /")
export const OK = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok"

export type Outcome = { text: string; ended: boolean; resetWith: string | null }

export async function edgeWorld(configure: (ctx: Ctx) => void = () => {}, site: Partial<WebSiteInput> = {}) {
  const w = await visitorWorld(configure)
  const vms = fakeWebVms(w.ctx)
  const app = {
    heard: "",
    sockets: [] as Socket[],
    onData: ((socket) => void socket.end(OK)) as (socket: Socket, text: string) => void,
  }
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    socket.on("error", () => {})
    socket.on("end", () => socket.bytesRead || socket.destroy())
    socket.on("data", (chunk) => {
      const text = chunk.toString("latin1")
      if (!app.sockets.includes(socket)) app.sockets.push(socket)
      app.heard += text
      app.onData(socket, text)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  cleanup(() => {
    for (const socket of app.sockets) socket.destroy()
    server.close()
  })
  const { port } = server.address() as AddressInfo
  const siteId = await hostedSite(w.ctx, w.teamWs, w.alice.id, siteInput(port, { name: "blog", subdomain: "blog", command: "sleep 600", ...site }))

  const open = (name = BLOG, address = VISITOR) => {
    const stream = w.peer.open({ purpose: "WEB_PUBLIC_HTTP", name, address })
    const received: Buffer[] = []
    stream.on("data", (chunk: Buffer) => received.push(chunk))
    return Object.assign(stream, { text: () => Buffer.concat(received).toString("latin1") })
  }
  const outcome = async (stream: FakeStream & { text(): string }): Promise<Outcome> => {
    await until(() => stream.ended || stream.resetWith, "the daemon never finished the stream")
    return { text: stream.text(), ended: stream.ended, resetWith: stream.resetWith }
  }
  const exchange = (raw: string | Buffer, { name, address }: { name?: string; address?: string } = {}) => {
    const stream = open(name, address)
    stream.end(typeof raw === "string" ? Buffer.from(raw, "latin1") : raw)
    return outcome(stream)
  }
  return { ...w, vms, app, siteId, open, outcome, exchange }
}

export const refused = (resetWith: string): Outcome => ({ text: "", ended: false, resetWith })
export const statusOf = ({ text }: Outcome) => Number(/^HTTP\/1\.1 (\d{3}) /.exec(text)?.[1])
