import { once } from "node:events"
import type { Server } from "node:http"
import { connect, createServer, type AddressInfo, type Socket } from "node:net"
import { join } from "node:path"
import { duplexPair } from "node:stream"
import { createAdaptorServer } from "@hono/node-server"
import { expect, test } from "vitest"

import { createApp } from "../src/daemon/http/app.ts"
import { ChannelSocket, type MuxChannel, type Sink } from "../src/daemon/ssh/mux.ts"
import { routeByHost } from "../src/daemon/web/proxy.ts"
import { serveShell } from "../src/exec/shell.ts"
import { encodeFrame, FRAME, FrameReader, u32 } from "../src/shared/ssh-mux.ts"
import { testContext, world } from "./helpers.ts"
import { portOf } from "./login-helpers.ts"
import { cleanup } from "./vm-helpers.ts"
import { fakeWebVms, freePort, hostedSite, siteInput, until, webContext } from "./web-helpers.ts"

const ANSWER = "the app said no"
const UPLOAD = 20 * 1024 * 1024

async function appThatNeverReads(): Promise<number> {
  const w = world()
  webContext(w.ctx)
  fakeWebVms(w.ctx)
  const command = `node -e 'require("http").createServer((q, s) => s.end("${ANSWER}")).listen(Number(process.env.PORT), "127.0.0.1")'`
  await hostedSite(w.ctx, w.teamWs, w.alice.id, siteInput(await freePort(), { command }))
  const server = createAdaptorServer({ fetch: createApp(w.ctx).fetch }) as Server
  routeByHost(w.ctx, server)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  cleanup(() => server.close())
  return (server.address() as AddressInfo).port
}

test("a visitor who uploads a large file gets the answer of an app that doesn't read it, and can go on using the connection", async () => {
  const port = await appThatNeverReads()
  const socket = connect(port, "127.0.0.1")
  cleanup(() => socket.destroy())
  let text = ""
  socket.on("data", (chunk) => (text += chunk))
  const body = Buffer.alloc(UPLOAD)
  const rounds = 15
  for (let round = 1; round <= rounds; round++) {
    socket.write(`POST / HTTP/1.1\r\nHost: demo.apps.test:8080\r\nContent-Length: ${body.length}\r\n\r\n`)
    if (!socket.write(body)) await once(socket, "drain", { signal: AbortSignal.timeout(5000) })
    await until(() => text.split("HTTP/1.1 ").length > round, `answer ${round}`)
  }
  await until(() => text.split(ANSWER).length > rounds, "the last answer")
  expect(text.match(/HTTP\/1\.1 \d+/g)).toEqual(Array(rounds).fill("HTTP/1.1 200"))
}, 60_000)

async function guestSocket() {
  const ctx = testContext()
  const peers: Socket[] = []
  const app = createServer({ pauseOnConnect: true }, (socket) => void peers.push(socket.on("error", () => {})))
  await new Promise<void>((resolve) => app.listen(0, "127.0.0.1", resolve))
  const [host, guest] = duplexPair()
  let deliver: (chunk: Buffer) => void = () => {}
  const shell = serveShell(
    { onData: (listener) => void (deliver = listener), write: portOf(guest).write },
    { cwd: "/", sftpServer: "", agentDir: join(ctx.paths.home, "agent"), env: {} },
  )
  cleanup(() => (shell.stop(), app.close()))
  const seen: { text: string; frames: number[] } = { text: "", frames: [] }
  const reader = new FrameReader()
  host.on("data", (chunk: Buffer) => {
    for (const { type, payload } of reader.push(chunk)) {
      if (type === FRAME.DATA) seen.text += payload.toString()
      else seen.frames.push(type)
    }
  })
  const open = async (window: number) => {
    deliver(encodeFrame(FRAME.OPEN, 1, { kind: "tcp", port: (app.address() as AddressInfo).port, conn: 1, window }))
    await until(() => peers.length > 0 && seen.frames.includes(FRAME.OPEN_OK), "the connection")
    return peers[0]!
  }
  return { seen, open, deliver: (frame: Buffer) => deliver(frame) }
}

test("what an app sent before it dropped the connection still arrives when more is written to it, and doesn't look like a clean end", async () => {
  const { seen, open, deliver } = await guestSocket()
  const app = await open(1024)
  deliver(encodeFrame(FRAME.DATA, 1, "unread"))
  await new Promise((resolve) => setTimeout(resolve, 50))
  app.write(ANSWER)
  app.resetAndDestroy()
  deliver(encodeFrame(FRAME.DATA, 1, "more"))
  await until(() => seen.frames.includes(FRAME.CLOSE), "the end of the connection")
  expect(seen).toEqual({ text: ANSWER, frames: [FRAME.OPEN_OK, FRAME.CLOSE] })
})

test("a visitor who takes the answer slowly also gets everything the app sent before it dropped the connection", async () => {
  const { seen, open, deliver } = await guestSocket()
  const app = await open(4)
  app.write("the app ")
  await until(() => seen.text === "the ", "the first bytes")
  app.write("said no")
  await new Promise((resolve) => setTimeout(resolve, 50))
  app.resetAndDestroy()
  await new Promise((resolve) => setTimeout(resolve, 50))
  for (let i = 0; i < 10; i++) {
    deliver(encodeFrame(FRAME.WINDOW_ADJUST, 1, u32(4)))
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  await until(() => seen.frames.includes(FRAME.CLOSE), "the end of the connection")
  expect(seen).toEqual({ text: ANSWER, frames: [FRAME.OPEN_OK, FRAME.CLOSE] })
})

test("hortusd passes on what it had received before a connection broke off, however late it is read, and doesn't report a clean end", async () => {
  let sink: Sink | undefined
  const channel = { attach: (attached: Sink) => (sink = attached), consumed: () => {}, close: () => {} } as unknown as MuxChannel
  const socket = new ChannelSocket(channel).pause()
  const seen: string[] = []
  socket.on("data", (chunk: Buffer) => seen.push(chunk.toString()))
  for (const event of ["end", "error", "close"]) socket.on(event, () => seen.push(event))
  sink!.data(Buffer.from("the app "), false)
  sink!.data(Buffer.from("said no"), false)
  sink!.close()
  await new Promise((resolve) => setTimeout(resolve, 20))
  expect(seen).toEqual([])
  socket.resume()
  await until(() => seen.includes("close"), "the end of the connection")
  expect([seen.slice(0, -1).join(""), seen.at(-1)]).toEqual([ANSWER, "close"])
})
