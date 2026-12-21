import { expect, test } from "vitest"

import { edgeWorld, GET } from "./relay-edge-helpers.ts"

const answer = (coding: string) => `HTTP/1.1 200 OK\r\nCache-Control: max-age=60\r\nTransfer-Encoding: ${coding}\r\n\r\nhalf of the page`

test("an answer with Transfer-Encoding identity, which only the end of the connection delimits, is marked private", async () => {
  const { app, exchange } = await edgeWorld()
  app.onData = (socket) => void socket.end(answer("identity"))
  expect((await exchange(GET)).text).toMatch(/\r\nCache-Control: private\r\n/i)
})

test.each(["identity", "gzip"])("an answer with Transfer-Encoding %s from an app that crashed halfway doesn't look complete", async (coding) => {
  const { app, exchange } = await edgeWorld()
  app.onData = (socket) => void socket.write(answer(coding), () => setTimeout(() => socket.resetAndDestroy(), 50))
  expect(await exchange(GET)).toMatchObject({ ended: false, resetWith: "ERR_EDGE_BAD_GATEWAY" })
})
