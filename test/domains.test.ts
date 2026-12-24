import { expect, test } from "vitest"

import { asciiDomain, customDomainProblem, wwwAlias } from "../src/shared/domains.ts"

const names = { console: "hortus.mybrand.com", web: "apps.mybrand.net", relay: "relay.hortus.me" }
const problem = (typed: string, www = false) => customDomainProblem(typed, www, names)
const label = (length: number) => "a".repeat(length)

test.each([
  "mybrand.net",
  "shop.mybrand.net",
  "www.mybrand.net",
  "a.io",
  "1.io",
  "xn--wgv71a119e.jp",
  "foo.xn--p1ai",
  "mytest.com",
  "example.dev",
  "testing.example.io",
  "localhost.me",
  "apps.mybrand.net",
])("%s is allowed", (domain) => {
  expect(problem(domain)).toBeNull()
  expect(asciiDomain(domain)).toBe(domain)
})

test("a parent of the Console's host, of the web base domain or of the relay's host is allowed", () => {
  for (const domain of ["mybrand.com", "mybrand.net", "hortus.me"]) expect(problem(domain, true)).toBeNull()
})

test.each([
  ["  MyBrand.NET  ", "mybrand.net"],
  ["mybrand.net.", "mybrand.net"],
  ["日本語.jp", "xn--wgv71a119e.jp"],
  ["日本語。jp", "xn--wgv71a119e.jp"],
  ["ＭＹＢｒａｎｄ．ｎｅｔ", "mybrand.net"],
  ["Bücher.Example.dev", "xn--bcher-kva.example.dev"],
  ["straße.de", "xn--strae-oqa.de"],
  ["shop.한국", "shop.xn--3e0b707e"],
  ["XN--WGV71A119E.JP", "xn--wgv71a119e.jp"],
])("%s means %s", (typed, domain) => {
  expect(problem(typed)).toBeNull()
  expect(asciiDomain(typed)).toBe(domain)
})

test.each([
  ["", "Enter a domain"],
  ["   ", "Enter a domain"],
  ["https://mybrand.net", "only the domain"],
  ["mybrand.net/shop", "only the domain"],
  ["mybrand.net:8443", "only the domain"],
  ["me@mybrand.net", "only the domain"],
  ["日本語.jp/店", "only the domain"],
  ["my brand.net", "isn't a valid domain"],
  ["日本 語.jp", "isn't a valid domain"],
  ["*.mybrand.net", "isn't a valid domain"],
  ["my_brand.net", "isn't a valid domain"],
  ["é_b.net", "isn't a valid domain"],
  ["é%2eb.net", "isn't a valid domain"],
  ["-mybrand.net", "isn't a valid domain"],
  ["mybrand-.net", "isn't a valid domain"],
  ["mybrand..net", "isn't a valid domain"],
  ["é..net", "isn't a valid domain"],
  [".mybrand.net", "isn't a valid domain"],
  ["mybrand.net..", "isn't a valid domain"],
  ["a‌b.net", "isn't a valid domain"],
  [`${label(64)}.net`, "isn't a valid domain"],
  [`${"é".repeat(70)}.net`, "isn't a valid domain"],
  ["203.0.113.7", "IP address"],
  ["１．２．３．４", "IP address"],
  ["mybrand.123", "IP address"],
  ["mybrand", "with its ending"],
  ["mybrand.n", "with its ending"],
  [[label(63), label(63), label(63), label(43), "net"].join("."), "at most 238 characters"],
  ["hortus.mybrand.com", "Console"],
  ["shop.hortus.mybrand.com", "Console"],
  ["blog.apps.mybrand.net", "the addresses under apps.mybrand.net"],
  ["relay.hortus.me", "belongs to the Relay"],
  ["edge.relay.hortus.me", "belongs to the Relay"],
])("%s is refused with what to do instead", (typed, why) => {
  expect(problem(typed)).toContain(why)
  expect(problem(typed)).toMatch(/\.$/)
})

test.each(["localhost", "local", "internal", "arpa", "invalid", "test", "example", "example.com", "example.net", "example.org"])(
  "%s and everything under it is refused",
  (reserved) => {
    for (const domain of [reserved, `shop.${reserved}`]) expect(problem(domain)).toContain(`under ${reserved}`)
  },
)

test("a custom domain can have 238 characters, and its www address may be longer than that", () => {
  const longest = [label(63), label(63), label(63), label(42), "net"].join(".")
  expect(longest).toHaveLength(238)
  expect(problem(longest, true)).toBeNull()
})

test("a redirect from www needs a domain without www whose www address hortus and the relay leave free", () => {
  expect(problem("www.mybrand.net", true)).toContain("enter the domain without it: mybrand.net.")
  expect(wwwAlias("mybrand.net")).toBe("www.mybrand.net")
  for (const key of ["console", "web", "relay"] as const) {
    const taken = { ...names, [key]: "www.brand.net" }
    expect(customDomainProblem("brand.net", false, taken)).toBeNull()
    expect(customDomainProblem("brand.net", true, taken)).toContain("www.brand.net can't redirect to brand.net")
  }
})

test("the web base domain itself can't redirect from www, because that is an app's address", () => {
  expect(problem(names.web, true)).toBe(
    "www.apps.mybrand.net is an app address on this server, so it can't redirect. Turn the redirect from www off. To use both names for one app, change its address to www.",
  )
})

test("a server without web apps or a relay reserves no names for them", () => {
  expect(customDomainProblem("blog.apps.mybrand.net", false, { ...names, web: null, relay: null })).toBeNull()
})
