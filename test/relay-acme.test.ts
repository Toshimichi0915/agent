import { X509Certificate } from "node:crypto"
import http from "node:http"
import https from "node:https"
import { connect, type AddressInfo, type Socket } from "node:net"
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest"

import { editConfig, loadConfig, savedConfig } from "../src/daemon/config.ts"
import { obtain, register, validationContext, type Authority, type Issuing, type OrderOptions } from "../src/daemon/relay/acme.ts"
import { newTlsKey } from "../src/daemon/relay/store.ts"
import { certificateErrorText } from "../src/shared/wording.ts"
import { authorityFor, passTime, reachable } from "./acme-helpers.ts"
import { problem, type FakeAcme, type FakeAnswer } from "./fake-acme.ts"
import { createFakeCa } from "./fake-ca.ts"
import { NO_AUTHORITY, testContext } from "./helpers.ts"
import { CONSOLE, useFakeTime } from "./relay-helpers.ts"

const JSON_TYPE = { "content-type": "application/json" }

afterEach(() => vi.restoreAllMocks())

async function authorityWorld() {
  const ctx = testContext()
  ctx.config.console.base_url = `https://${CONSOLE}`
  const records = new Map<string, string>()
  const { acme, idle } = await authorityFor(ctx, {
    txt: (fqdn) => [...records].flatMap(([name, value]) => (name === fqdn ? [value] : [])),
    open: reachable(ctx),
  })
  useFakeTime()
  const withdrawn: string[] = []
  const cancel = new AbortController()
  const { signal } = cancel
  const authority: Authority = { directoryUrl: acme.directoryUrl, ca: [acme.root.cert], accountKey: newTlsKey(), accountUrl: null }
  const finish = async <T>(work: Promise<T>): Promise<T> => {
    let done = false
    void work.catch(() => {}).finally(() => (done = true))
    for (let i = 0; i < 60 && !done; i++) await passTime(1000, idle)
    if (!done) throw new Error("it isn't done after a minute")
    return work
  }
  const registered = async () => (authority.accountUrl = await finish(register(authority, signal)))
  const order = (options: Partial<OrderOptions> = {}) => {
    const { name, challenge } = { name: CONSOLE, challenge: "tls-alpn-01", ...options }
    return obtain(authority, {
      name,
      challenge: "tls-alpn-01",
      issuing: null,
      signal,
      onIssuing: () => {},
      prove: async (answer, authorization) => {
        if (challenge === "dns-01") records.set(`_acme-challenge.${name.replace("*.", "")}`, answer)
        else ctx.runtime.acmeChallenges.set(name, await validationContext(authorization, answer))
        return () => void withdrawn.push(name)
      },
      ...options,
    })
  }
  return { ctx, acme, idle, authority, cancel, withdrawn, finish, registered, order }
}

const asked = (acme: FakeAcme, path: string | RegExp) => acme.requests.filter((request) => request.split(" ")[1]!.match(path)).length
const answering = (path: string | RegExp, answer: FakeAnswer | "hang" | "drop") => (asked: string) => (asked.match(path) ? answer : null)
const failureOf = (work: Promise<unknown>) =>
  work.then(
    () => Promise.reject(new Error("it succeeded")),
    (error: Error) => error,
  )

describe("an order", () => {
  test("gets a certificate for exactly one name, with a new P-384 key, after a TLS-ALPN-01 check", async () => {
    const w = await authorityWorld()
    await w.registered()
    const { key, chain, notBefore, notAfter } = await w.finish(w.order())
    const leaf = new X509Certificate(chain)
    expect(leaf.subjectAltName).toBe(`DNS:${CONSOLE}`)
    expect(leaf.checkPrivateKey(key)).toBe(true)
    expect(key.asymmetricKeyDetails).toEqual({ namedCurve: "secp384r1" })
    expect(key.equals(w.authority.accountKey)).toBe(false)
    expect([notBefore, notAfter]).toEqual([leaf.validFromDate, leaf.validToDate])
    expect(w.withdrawn).toEqual([CONSOLE])
    expect(w.acme.orders).toMatchObject([{ status: "valid", challenge: "tls-alpn-01" }])
  })

  test("gets a wildcard certificate after a DNS-01 check", async () => {
    const w = await authorityWorld()
    await w.registered()
    const { chain } = await w.finish(w.order({ name: "*.demo.hortus.app", challenge: "dns-01" }))
    expect(new X509Certificate(chain).subjectAltName).toBe("DNS:*.demo.hortus.app")
    expect(w.acme.orders).toMatchObject([{ name: "*.demo.hortus.app", challenge: "dns-01" }])
  })

  test("works for a name longer than the 64 characters a common name can have", async () => {
    const w = await authorityWorld()
    await w.registered()
    const name = `${"a".repeat(50)}.${"b".repeat(50)}.hortus.app`
    w.acme.onValidation = (order) => void (order.name = name)
    const { chain } = await w.finish(w.order({ name, challenge: "dns-01" }))
    expect(new X509Certificate(chain).subjectAltName).toBe(`DNS:${name}`)
  })

  test("a name that fails its check ends the order, with the authority's reason", async () => {
    const w = await authorityWorld()
    await w.registered()
    w.acme.refuses = "Cannot negotiate ALPN protocol"
    expect(await failureOf(w.finish(w.order()))).toMatchObject({
      code: "tls-alpn-01_failed",
      message: expect.stringMatching(/couldn't check demo\.hortus\.me: .*Cannot negotiate ALPN protocol/),
    })
    expect(w.withdrawn).toEqual([CONSOLE])
    expect(asked(w.acme, "/finalize")).toBe(0)
  })

  test("needs a check that the authority offers", async () => {
    const w = await authorityWorld()
    await w.registered()
    w.acme.offers = ["dns-01"]
    expect(await failureOf(w.finish(w.order()))).toMatchObject({ code: "tls-alpn-01_failed", message: expect.stringContaining("doesn't offer") })
  })

  test("stops at once when it is cancelled, also while the authority doesn't answer, and takes its proof back", async () => {
    const w = await authorityWorld()
    await w.registered()
    w.acme.onRequest = answering("/challenge/", "hang")
    const work = w.order()
    void work.catch(() => {})
    await passTime(0, w.idle)
    expect(w.acme.hanging).toBe(1)
    w.cancel.abort(new Error("cancelled"))
    await expect(work).rejects.toThrow("cancelled")
    expect(w.withdrawn).toEqual([CONSOLE])
  })
})

describe("chains", () => {
  const weak = (root: Parameters<typeof createFakeCa>[2]) => createFakeCa("Weak Intermediate", "P-256", root)

  test("an alternate is used when the usual one has a P-256 key", async () => {
    const w = await authorityWorld()
    await w.registered()
    const strong = w.acme.issuers[0]!
    w.acme.issuers = [await weak(w.acme.root), await createFakeCa("Short RSA", "RSA-2048", w.acme.root), strong]
    const { chain } = await w.finish(w.order())
    expect(new X509Certificate(chain).issuer).toBe("CN=Fake Intermediate")
    expect(w.acme.orders).toHaveLength(1)
  })

  test("RSA keys of 3072 bits are strong enough", async () => {
    const w = await authorityWorld()
    await w.registered()
    w.acme.issuers = [await createFakeCa("Long RSA", "RSA-3072", w.acme.root)]
    const { chain } = await w.finish(w.order())
    expect(new X509Certificate(chain).issuer).toBe("CN=Long RSA")
  })

  test("the order fails when every chain has a weak key", async () => {
    const w = await authorityWorld()
    await w.registered()
    w.acme.issuers = [await weak(w.acme.root), await createFakeCa("Short RSA", "RSA-2048", w.acme.root)]
    expect(await failureOf(w.finish(w.order()))).toMatchObject({ code: "weak_chain", message: expect.stringContaining("relay.acme.directory_url") })
  })

  test("a weak root counts too, when hortus knows it", async () => {
    const w = await authorityWorld()
    await w.registered()
    const root = await createFakeCa("Old Root", "P-256")
    w.acme.issuers = [await createFakeCa("New Intermediate", "P-384", root)]
    w.authority.ca!.push(root.cert)
    expect(await failureOf(w.finish(w.order()))).toMatchObject({ code: "weak_chain" })
  })
})

describe("an authority that fails", () => {
  test.each<[string, FakeAnswer | "drop", object]>([
    ["a rate limit", problem(429, "rateLimited", "Too many", { "retry-after": "90" }), { code: "rateLimited", retryAfterS: 90 }],
    ["a rate limit without a time", problem(429, "rateLimited", "Too many"), { code: "rateLimited", retryAfterS: null }],
    ["a plain 429", { status: 429, headers: { "retry-after": "7" } }, { code: "rateLimited", retryAfterS: 7 }],
    ["a problem of its own", problem(500, "serverInternal", "Oops"), { code: "serverInternal", message: expect.stringContaining("Oops") }],
    ["maintenance", { status: 503, headers: { "retry-after": "120" }, body: "<h1>Back soon</h1>" }, { code: "http_503", retryAfterS: 120 }],
    ["a refusal", problem(403, "rejectedIdentifier", "Not this name"), { code: "rejectedIdentifier" }],
    [
      "something its owner has to do in a browser",
      { status: 403, body: { type: "urn:ietf:params:acme:error:userActionRequired", detail: "New terms", instance: "https://ca.test/agree?to=2" } },
      { code: "userActionRequired", message: expect.stringMatching(/answered: New terms \(to go on, open https:\/\/ca\.test\/agree\?to=2\)$/) },
    ],
    ["a redirect", { status: 302, headers: { location: "https://localhost:1/elsewhere" } }, { code: "http_302" }],
    ["a lost connection", "drop", { code: "unreachable" }],
  ])("%s ends the order after one request, instead of asking again", async (_what, answer, expected) => {
    const w = await authorityWorld()
    await w.registered()
    w.acme.onRequest = answering("/new-order", answer)
    expect(await failureOf(w.finish(w.order()))).toMatchObject(expected)
    expect(asked(w.acme, "/new-order")).toBe(1)
  })

  test("a date in Retry-After is understood, and one in the past is ignored", async () => {
    const w = await authorityWorld()
    await w.registered()
    const at = (ms: number) => ({ "retry-after": new Date(Date.now() + ms).toUTCString() })
    w.acme.onRequest = answering("/new-order", problem(429, "rateLimited", "Too many", at(3_600_000)))
    const { retryAfterS } = (await failureOf(w.finish(w.order()))) as unknown as { retryAfterS: number }
    expect(retryAfterS).toBeGreaterThan(3590)
    expect(retryAfterS).toBeLessThanOrEqual(3600)
    w.acme.onRequest = answering("/new-order", problem(429, "rateLimited", "Too many", at(-60_000)))
    expect(await failureOf(w.finish(w.order()))).toMatchObject({ retryAfterS: null })
  })

  test("one that needs an account set up in advance is said not to work with hortus", async () => {
    const w = await authorityWorld()
    w.acme.onRequest = answering("/account", problem(403, "externalAccountRequired", "Bind your account"))
    const { code } = (await failureOf(w.registered())) as unknown as { code: string }
    expect(certificateErrorText(code)).toMatch(/set up with it in advance, which hortus doesn't support\. Choose another one/)
  })

  test("an old nonce is replaced, but not for ever", async () => {
    const w = await authorityWorld()
    await w.registered()
    let left = 2
    w.acme.onRequest = (path) => (path === "/new-order" && left-- > 0 ? problem(400, "badNonce", "Old") : null)
    await w.finish(w.order())
    expect(w.acme.orders).toHaveLength(1)
    w.acme.requests.length = 0
    w.acme.onRequest = answering("/new-order", problem(400, "badNonce", "Old"))
    await failureOf(w.finish(w.order()))
    expect(asked(w.acme, "/new-order")).toBeLessThanOrEqual(6)
  })

  test("answers that make no sense end the order", async () => {
    const w = await authorityWorld()
    await w.registered()
    for (const answer of [
      { status: 200, headers: JSON_TYPE, body: "{" },
      { status: 200, body: "<html>" },
    ]) {
      w.acme.onRequest = answering("/directory", answer)
      expect(await failureOf(w.finish(w.order()))).toBeInstanceOf(Error)
    }
    expect(w.acme.orders).toEqual([])
  })

  test("an address without https is never used", async () => {
    const w = await authorityWorld()
    await w.registered()
    const url = (path: string) => new URL(path, w.acme.directoryUrl).href
    const directory = { newNonce: url("/nonce"), newAccount: url("/account"), newOrder: "http://localhost:1/new-order" }
    w.acme.onRequest = answering("/directory", { status: 200, body: directory })
    expect(await failureOf(w.finish(w.order()))).toMatchObject({ code: "insecure", message: expect.stringContaining("http://localhost:1/new-order") })
  })

  test("an authority whose own certificate isn't trusted is sent nothing", async () => {
    const w = await authorityWorld()
    w.authority.ca = null
    expect(await failureOf(w.finish(register(w.authority, w.cancel.signal)))).toMatchObject({
      code: "unreachable",
      message: expect.stringMatching(/localhost:\d+ can't be reached \([A-Z_]+\)/),
    })
    expect(w.acme.requests).toEqual([])
  })
})

describe("an order the authority may already have issued", () => {
  async function interrupted(at: RegExp) {
    const w = await authorityWorld()
    await w.registered()
    const issuing: Issuing[] = []
    let interrupts = true
    w.acme.onRequest = (path) => (interrupts && w.acme.orders[0]?.certificateKey && at.test(path) ? "drop" : null)
    await failureOf(w.finish(w.order({ onIssuing: (started) => void issuing.push(started) })))
    interrupts = false
    expect(issuing).toHaveLength(1)
    return { ...w, issuing: issuing[0]! }
  }

  test("is finished with the same key, without a new order", async () => {
    const w = await interrupted(/^\/order\/0$/)
    const { key, chain } = await w.finish(w.order({ issuing: w.issuing }))
    expect(key.equals(w.issuing.key)).toBe(true)
    expect(new X509Certificate(chain).checkPrivateKey(key)).toBe(true)
    expect([w.acme.orders.length, asked(w.acme, "/finalize")]).toEqual([1, 1])
  })

  test("is sent its certificate request again when that never arrived", async () => {
    const w = await authorityWorld()
    await w.registered()
    const issuing: Issuing[] = []
    w.acme.onRequest = answering("/finalize", "drop")
    await failureOf(w.finish(w.order({ onIssuing: (started) => void issuing.push(started) })))
    w.acme.onRequest = () => null
    const { key } = await w.finish(w.order({ issuing: issuing[0]! }))
    expect(key.equals(issuing[0]!.key)).toBe(true)
    expect(w.acme.orders).toMatchObject([{ status: "valid" }])
  })

  test.each<[string, FakeAnswer]>([
    ["unknown", problem(404, "malformed", "No such order")],
    ["of another account", problem(403, "unauthorized", "Not yours")],
    ["invalid", { status: 200, body: { status: "invalid", authorizations: [], finalize: "" } }],
  ])("is reported as gone when the authority calls it %s", async (_what, answer) => {
    const w = await interrupted(/^\/order\/0$/)
    w.acme.onRequest = answering(/^\/order\/0$/, answer)
    expect(await failureOf(w.finish(w.order({ issuing: w.issuing })))).toMatchObject({ code: "gone" })
    expect(w.acme.orders).toHaveLength(1)
  })

  test("is kept when the authority only has a problem", async () => {
    const w = await interrupted(/^\/order\/0$/)
    w.acme.onRequest = answering(/^\/order\/0$/, problem(500, "serverInternal", "Oops"))
    expect(await failureOf(w.finish(w.order({ issuing: w.issuing })))).toMatchObject({ code: "serverInternal" })
  })
})

describe("the account", () => {
  test("is created once, with the terms agreed, and found again by its key", async () => {
    const w = await authorityWorld()
    const first = await w.registered()
    expect(first).toMatch(/^https:\/\/localhost:\d+\/account\/0$/)
    w.authority.accountUrl = null
    expect(await w.registered()).toBe(first)
    expect(w.acme.accounts).toHaveLength(1)
  })
})

describe("what the rest relies on", () => {
  test("every request goes through hortus's own function, also after an update of acme-client", async () => {
    const w = await authorityWorld()
    w.acme.issuers = [await createFakeCa("Weak", "P-256", w.acme.root), ...w.acme.issuers]
    const others = vi.spyOn(http.Agent.prototype, "addRequest" as never)
    await w.registered()
    await w.finish(w.order())
    expect(others).not.toHaveBeenCalled()
    expect(w.acme.violations).toEqual([])
    expect(w.acme.requests.length).toBeGreaterThan(10)
  })

  test("HTTPS_PROXY leads to the authority, without its password in a message", async () => {
    const targets: string[] = []
    const proxy = http.createServer().on("connect", (request, socket: Socket) => {
      targets.push(request.url!)
      const upstream = connect(Number(request.url!.split(":")[1]), "127.0.0.1", () => socket.write("HTTP/1.1 200 OK\r\n\r\n"))
      upstream.pipe(socket).pipe(upstream)
      for (const end of [socket, upstream]) end.on("error", () => [socket, upstream].forEach((other) => other.destroy()))
    })
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve))
    onTestFinished(() => void proxy.close())
    const w = await authorityWorld()
    vi.stubEnv("HTTPS_PROXY", `http://me:secret@127.0.0.1:${(proxy.address() as AddressInfo).port}`)
    await w.registered()
    expect(new Set(targets)).toEqual(new Set([new URL(w.acme.directoryUrl).host]))
    vi.stubEnv("HTTPS_PROXY", "http://me:secret@127.0.0.1:1")
    const error = await failureOf(w.finish(w.order()))
    expect(error).toMatchObject({ code: "unreachable", message: expect.stringMatching(/ can't be reached\. The proxy http:\/\/127\.0\.0\.1:1 .*ECONNREFUSED/) })
  })

  test("an https:// proxy is checked by its own address, also when that is an IP address", async () => {
    const proxy = https.createServer(await (await createFakeCa()).issue("proxy.example.net"))
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve))
    onTestFinished(() => void proxy.close())
    const w = await authorityWorld()
    const at = `https://127.0.0.1:${(proxy.address() as AddressInfo).port}`
    vi.stubEnv("HTTPS_PROXY", at)
    expect((await failureOf(w.registered())).message).toMatch(new RegExp(`The proxy ${at} .*CERT`))
  })

  test("a test context can't reach a real authority, also after a restart or an edit of its settings", () => {
    const ctx = testContext()
    editConfig(ctx, (config) => void (config.limits.global_daily_usd = 1))
    for (const { relay } of [ctx.config, savedConfig(ctx.paths), loadConfig(ctx.paths)]) expect(relay.acme.directory_url).toBe(NO_AUTHORITY)
  })
})
