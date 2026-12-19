import { afterEach, beforeEach, expect, test, vi } from "vitest"

import { BY_NAME, orderWorld, refused, WILDCARD } from "./acme-helpers.ts"
import { problem } from "./fake-acme.ts"

const MINUTE = 60_000
const HOUR = 60 * MINUTE

beforeEach(() => {
  for (const method of ["log", "warn", "error"] as const) vi.spyOn(console, method).mockImplementation(() => {})
})
afterEach(() => vi.restoreAllMocks())

test("an order about to be issued, started while the clock was ahead, is still tried again only after a pause once the clock is right", async () => {
  const w = await orderWorld()
  let downloads = 0
  w.acme.onRequest = (path) => {
    if (!path.startsWith("/certificate/")) return null
    return ++downloads > 20 ? "hang" : problem(503, "serverInternal", "Try later")
  }
  w.join(BY_NAME)
  await w.pass(MINUTE)
  expect(downloads).toBe(1)
  vi.setSystemTime(Date.now() - 9 * HOUR)
  await w.pass(20 * MINUTE)
  expect(downloads).toBeLessThanOrEqual(4)
})

test("the pause after the relay's limit on DNS records, reached while the clock was ahead, doesn't last until that time comes", async () => {
  const w = await orderWorld()
  w.records.answers = () => Promise.reject(refused("dns01_rate_limited"))
  w.join()
  await w.pass(MINUTE)
  expect(w.valid()).not.toContain(WILDCARD)
  w.records.answers = () => undefined
  vi.setSystemTime(Date.now() - 9 * HOUR)
  await w.pass(HOUR)
  expect(w.valid()).toContain(WILDCARD)
})
