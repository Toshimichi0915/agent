import { createPublicKey } from "node:crypto"
import { afterEach, expect, test, vi } from "vitest"

import { createContext } from "../src/daemon/context.ts"
import {
  activeEnrollment,
  beginEnrollment,
  cancelLeaving,
  completeEnrollment,
  finishLeaving,
  identityKey,
  isOwnConnId,
  markJoined,
  newConnId,
  pendingEnrollment,
  pendingLogin,
  saveLogin,
  savePolicy,
  startLeaving,
  storedPolicy,
} from "../src/daemon/relay/store.ts"
import { testContext } from "./helpers.ts"

afterEach(() => void vi.useRealTimers())

const ENDPOINT = "relay.example.net"
const DEMO = { instanceId: "demo", consoleHost: "demo.hortus.me", webBaseDomain: "demo.hortus.app", policy: { plan: "free", max_web_sites: 3 } } as const

function enrolled(ctx = testContext()) {
  completeEnrollment(ctx, beginEnrollment(ctx, ENDPOINT, "token-a"), DEMO)
  return ctx
}

test("a retry with the same relay and token keeps the key, and any other attempt gets a new one", () => {
  const ctx = testContext()
  const key = beginEnrollment(ctx, ENDPOINT, "token-a")
  expect(beginEnrollment(ctx, ENDPOINT, "token-a")).toBe(key)
  const second = beginEnrollment(ctx, ENDPOINT, "token-b")
  const third = beginEnrollment(ctx, "other.example.net", "token-b")
  expect(new Set([key, second, third]).size).toBe(3)
  expect(pendingEnrollment(ctx)).toMatchObject({ public_key: third, endpoint: "other.example.net" })
  expect(activeEnrollment(ctx)).toBeUndefined()
})

test("an unfinished login is kept encrypted for a retry, and belongs to its own key", () => {
  const ctx = testContext()
  const login = {
    device_code: "device-secret",
    user_code: "BCDF",
    verification_url: "https://hortus.test/enroll",
    interval_s: 5,
    expires: "2030-01-01T00:00:00Z",
  }
  const key = beginEnrollment(ctx, ENDPOINT, null)
  saveLogin(ctx, key, login)
  expect(beginEnrollment(ctx, ENDPOINT, null, { login: true })).toBe(key)
  expect(pendingLogin(ctx)).toEqual(login)
  expect(pendingEnrollment(ctx)!.encrypted_login!.includes("device-secret")).toBe(false)
  const fresh = beginEnrollment(ctx, ENDPOINT, null, { login: true, fresh: true })
  expect(fresh).not.toBe(key)
  expect(pendingLogin(ctx)).toBeNull()
  expect(() => saveLogin(ctx, key, login)).toThrow("Another enrollment was started")
  saveLogin(ctx, fresh, login)
  expect(beginEnrollment(ctx, ENDPOINT, null)).not.toBe(fresh)
})

test("the private key is stored encrypted, belongs to the public key and still opens after a restart", () => {
  const ctx = enrolled()
  const row = activeEnrollment(ctx)!
  const der = identityKey(ctx, row).export({ format: "der", type: "pkcs8" })
  expect(row.encrypted_private_key.includes(der.subarray(-32))).toBe(false)
  const restarted = createContext(ctx.paths.home)
  expect(createPublicKey(identityKey(restarted, activeEnrollment(restarted)!)).export({ format: "jwk" }).x).toBe(row.public_key)
  restarted.db.close()
})

test("the enrollment in use stays until a new one is complete, and then the old identity is gone", () => {
  const ctx = enrolled()
  const old = activeEnrollment(ctx)!
  markJoined(ctx)
  const next = beginEnrollment(ctx, ENDPOINT, "token-b")
  expect(activeEnrollment(ctx)).toMatchObject({ public_key: old.public_key, instance_id: "demo", joined: 1 })
  completeEnrollment(ctx, next, { ...DEMO, instanceId: "second", webBaseDomain: null })
  expect(activeEnrollment(ctx)).toMatchObject({ public_key: next, instance_id: "second", web_base_domain: null, joined: 0, token_id: null })
  expect(pendingEnrollment(ctx)).toBeUndefined()
  expect(ctx.db.all("SELECT 1 FROM relay_enrollments")).toHaveLength(1)
})

test("an answer to an attempt that was replaced by a newer one is refused and changes nothing", () => {
  const ctx = enrolled()
  const before = activeEnrollment(ctx)
  const stale = beginEnrollment(ctx, ENDPOINT, "token-b")
  const newest = beginEnrollment(ctx, ENDPOINT, "token-c")
  expect(() => completeEnrollment(ctx, stale, DEMO)).toThrow("Another enrollment was started")
  expect(activeEnrollment(ctx)).toEqual(before)
  expect(pendingEnrollment(ctx)!.public_key).toBe(newest)
})

test("a policy update replaces only the members it carries", () => {
  const ctx = testContext()
  expect(storedPolicy(ctx)).toEqual({})
  enrolled(ctx)
  savePolicy(ctx, { max_web_sites: 10, blocked_sni: [{ subdomain: "blog", reason: "abuse" }] })
  savePolicy(ctx, { allow_public_sites: true })
  expect(storedPolicy(ctx)).toEqual({ plan: "free", max_web_sites: 10, blocked_sni: [{ subdomain: "blog", reason: "abuse" }], allow_public_sites: true })
})

test("only an instance that has joined the relay has something to leave, and turning the relay on again cancels leaving", () => {
  const ctx = enrolled()
  const state = () => activeEnrollment(ctx)!
  startLeaving(ctx)
  expect(state()).toMatchObject({ status: "enrolled", leaving_since: null })
  markJoined(ctx)
  startLeaving(ctx)
  expect(state()).toMatchObject({ status: "leaving", joined: 1, leaving_since: expect.any(String) })
  cancelLeaving(ctx)
  expect(state()).toMatchObject({ status: "enrolled", joined: 1, leaving_since: null })
  startLeaving(ctx)
  finishLeaving(ctx)
  expect(state()).toMatchObject({ status: "enrolled", joined: 0, leaving_since: null, instance_id: "demo" })
})

test("the daemon recognises its own connection ids for 10 minutes, also after a restart", () => {
  vi.useFakeTimers()
  const ctx = testContext()
  const id = newConnId(ctx)
  expect(id).toMatch(/^[A-Za-z0-9_-]{22}$/)
  expect(isOwnConnId(ctx, "someone-else")).toBe(false)
  const restarted = createContext(ctx.paths.home)
  expect(isOwnConnId(restarted, id)).toBe(true)
  restarted.db.close()
  vi.advanceTimersByTime(10 * 60_000 + 1)
  expect(isOwnConnId(ctx, id)).toBe(false)
  newConnId(ctx)
  expect(ctx.db.all("SELECT 1 FROM relay_conn_ids")).toHaveLength(1)
})
