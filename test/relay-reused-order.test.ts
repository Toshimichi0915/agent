import { afterEach, beforeEach, expect, test, vi } from "vitest"

import { RequestError } from "../src/daemon/relay/connection.ts"
import { orderWorld, refused, WILDCARD } from "./acme-helpers.ts"

const SECOND = 1000

beforeEach(() => {
  for (const method of ["log", "warn", "error"] as const) vi.spyOn(console, method).mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

test("a DNS record in use isn't removed by the clean-up of an earlier attempt for which the authority gave out the same order, as Let's Encrypt does", async () => {
  const w = await orderWorld()
  vi.spyOn(Math, "random").mockReturnValue(0.9)
  w.acme.onRequest = (path, payload) => {
    const open = path === "/new-order" && w.acme.orders.findLast(({ name, status }) => name === payload!.identifiers[0].value && status === "pending")
    if (!open) return null
    const url = (rest: string) => new URL(rest, w.acme.directoryUrl).href
    const body = { status: "pending", authorizations: [url(`/authorization/${open.id}`)], finalize: url(`/order/${open.id}/finalize`) }
    return { status: 201, headers: { location: url(`/order/${open.id}`) }, body: { ...body, identifiers: payload!.identifiers } }
  }
  let isDown = true
  w.records.answers = ({ type }) => {
    if (!isDown) return undefined
    return Promise.reject(type === "ACME_DNS01_SET" ? new RequestError("timeout", "The relay didn't answer in time.") : refused("dns01_backend_error"))
  }
  w.records.hintMs = 30 * SECOND
  w.join()
  await w.pass(30 * SECOND)
  expect(w.valid()).not.toContain(WILDCARD)

  isDown = false
  w.orders.retry(WILDCARD)
  await w.pass(60 * SECOND)
  expect(w.acme.ordered(WILDCARD)).toHaveLength(1)
  expect(w.records.asked.map(({ type }) => type).filter((type) => type === "ACME_DNS01_SET")).toHaveLength(2)
  expect(w.valid()).toContain(WILDCARD)
})
