import type { IncomingMessage, Server } from "node:http"
import { parse } from "hono/utils/cookie"
import { WebSocketServer, type WebSocket } from "ws"

import type { Ctx } from "../context.ts"
import { authenticate, sessionCookieName } from "../core/auth.ts"
import { redeemLoginVmTicket } from "../core/loginvm.ts"
import type { LoginVm, Stream } from "../runtime.ts"
import { connectVnc, type VncLink } from "../vm/vnc.ts"

export const VNC_PROTOCOL = "hortus.vnc"
const VNC_PATH = /^\/api\/login-vms\/([^/?]+)\/vnc$/
const MAX_MESSAGE_BYTES = 1024 * 1024

type Admitted = { vm: LoginVm; userId: string; sessionHash: string }

function admit(ctx: Ctx, request: IncomingMessage): Admitted | null {
  const base = new URL(ctx.config.console.base_url)
  const id = VNC_PATH.exec(request.url ?? "")?.[1]
  if (!id || request.headers.origin !== base.origin || request.headers.host !== base.host) return null
  const token = parse(request.headers.cookie ?? "")[sessionCookieName(ctx)]
  const session = token ? authenticate(ctx, token) : undefined
  const vm = ctx.runtime.loginVms.get(id)
  if (!session || !vm || vm.startedByUserId !== session.user.id) return null
  const offered = (request.headers["sec-websocket-protocol"] ?? "").split(",").map((protocol) => protocol.trim())
  if (!offered.includes(VNC_PROTOCOL) || !redeemLoginVmTicket(vm, offered, session.sessionHash)) return null
  return { vm, userId: session.user.id, sessionHash: session.sessionHash }
}

async function view(ctx: Ctx, { vm, userId, sessionHash }: Admitted, socket: WebSocket): Promise<void> {
  vm.viewer?.close()
  let link: VncLink | undefined
  const close = () => {
    if (vm.viewer === viewer) vm.viewer = null
    ctx.runtime.streams.delete(session)
    link?.close()
    socket.close()
  }
  const viewer = { close }
  const session: Stream = { userId, sessionHash, send: () => {}, close }
  vm.viewer = viewer
  ctx.runtime.streams.add(session)
  socket.on("close", close)
  socket.on("error", close)
  try {
    const guest = await vm.guest
    if (!guest || vm.viewer !== viewer) return close()
    link = await connectVnc(guest, (chunk, sent) => socket.send(chunk, sent))
  } catch {
    return close()
  }
  if (vm.viewer !== viewer) return link.close()
  socket.on("message", (data: Buffer) => link.write(data) || close())
}

export function serveVnc(ctx: Ctx, server: Pick<Server, "on">): void {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: MAX_MESSAGE_BYTES, handleProtocols: () => VNC_PROTOCOL })
  server.on("upgrade", (request, socket, head) => {
    const admitted = admit(ctx, request)
    if (!admitted) return void socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
    sockets.handleUpgrade(request, socket, head, (accepted) => void view(ctx, admitted, accepted))
  })
}
