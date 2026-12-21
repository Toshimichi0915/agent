import { expect, test } from "vitest"

import { BLOG, edgeWorld } from "./relay-edge-helpers.ts"

const UPGRADE = [
  "GET /socket HTTP/1.1",
  `Host: ${BLOG}`,
  "Connection: Upgrade",
  "Upgrade: websocket",
  "Sec-WebSocket-Version: 13",
  "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
  "",
  "",
].join("\r\n")

test("an app that refuses a WebSocket from the relay with a large page gets all of it through", async () => {
  const w = await edgeWorld()
  const page = "x".repeat(400_000)
  w.app.onData = (socket) => void socket.end(`HTTP/1.1 403 Forbidden\r\nContent-Length: ${page.length}\r\n\r\n${page}`)
  const stream = w.open()
  stream.write(UPGRADE)
  await w.outcome(stream).catch(() => {})
  expect(stream.text().split("\r\n\r\n")[1]?.length).toBe(page.length)
  expect([stream.ended, stream.resetWith]).toEqual([true, null])
})
