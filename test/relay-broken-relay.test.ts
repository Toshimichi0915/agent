import { expect, test } from "vitest"

import { relayWorld, until } from "./relay-helpers.ts"

const ACK = { revision: 1, plan: "oss", max_web_sites: 0, allow_public_sites: true, console_accepted: true, ssh_accepted: true, rejected: [] }

test("a message with thousands of mistakes gives a problem short enough to read, store and show", async () => {
  const { connect } = await relayWorld()
  const { connection, peer } = await connect()
  peer.control("SYNC_ROUTES_ACK", { ...ACK, accepted: Array(30_000).fill(0) })
  const { message } = await connection.closed
  expect(message.length).toBeLessThan(1000)
})

test("a relay that keeps opening streams without reading the answers is given up before they fill the memory", async () => {
  const { connect } = await relayWorld()
  const { connection, peer } = await connect({ onStream: (stream) => stream.reset("ERR_ROUTE_REMOVED") })
  peer.step = "ended"
  peer.socket.pause()
  for (let i = 0; i < 300_000 && !connection.closing; i++) {
    peer.frame({ type: "STREAM_OPEN", stream: 2 * i + 1, prelude: { purpose: "WEB_HTTP", name: "blog.demo.hortus.app", address: "203.0.113.7", port: 1 } })
    if (i % 1000 === 0) await new Promise((resolve) => setImmediate(resolve))
  }
  await until(() => connection.closing || peer.socket.bufferedAmount === 0, "the streams never reached the daemon")
  await new Promise((resolve) => setTimeout(resolve, 2000))
  expect(connection.closing).toBe(true)
})
