import { expect, test } from "vitest"

import { configSchema } from "../src/daemon/config.ts"

type Names = { endpoint?: unknown; console?: string; web?: string | null; relay?: object }

const parse = ({ endpoint = "relay.example.net", console = "https://hortus.example.net", web = "apps.example.net", relay }: Names) =>
  configSchema.safeParse({ console: { base_url: console }, web: { base_domain: web }, relay: { enabled: true, endpoint, ...relay } })
const problem = (names: Names) =>
  parse(names)
    .error?.issues.map((issue) => issue.message)
    .join(" ") ?? ""
const label = "a".repeat(63)

test("without relay settings the relay is off, its address unset and the CA is Let's Encrypt", () => {
  expect(configSchema.parse({}).relay).toEqual({
    enabled: false,
    endpoint: null,
    ca_bundle: null,
    spki_pin: null,
    allow_private_endpoint: false,
    ssh_enabled: true,
    l7_public_edge: true,
    acme: { directory_url: "https://acme-v02.api.letsencrypt.org/directory", ca_bundle: null, prefer_dns01_wildcard: true },
  })
})

test("relay.endpoint is a host name with an optional port, stored in lowercase", () => {
  expect(parse({ endpoint: "Relay.Example.NET" }).data!.relay.endpoint).toBe("relay.example.net")
  expect(parse({ endpoint: "relay.example.net:8443" }).success).toBe(true)
  for (const endpoint of [
    "192.0.2.1",
    "[2001:db8::1]:443",
    "https://relay.example.net",
    "relay.example.net/x",
    "relay.example.net:0",
    "relay.example.net:65536",
    "a_b.example",
    "",
  ]) {
    expect(problem({ endpoint }), endpoint).toContain("relay.endpoint must be the relay's host name")
  }
})

test("the relay can't be turned on without its address", () => {
  expect(problem({ endpoint: null })).toBe("Set relay.endpoint to the relay's host name before turning the relay on.")
})

test("with a relay the Console needs an https address with a host name and no port", () => {
  for (const console of ["http://hortus.example.net", "https://hortus.example.net:8443", "https://192.0.2.1", "https://[2001:db8::1]"]) {
    expect(problem({ console }), console).toContain("With a relay, console.base_url must be an https:// address")
  }
  expect(parse({ console: "https://hortus.example.net:443", web: null }).success).toBe(true)
})

test("the relay, the Console and web apps may not share a name or sit under one another", () => {
  expect(problem({ endpoint: "hortus.example.net:8443" })).toContain("relay.endpoint and console.base_url are both hortus.example.net")
  expect(problem({ web: "hortus.example.net" })).toContain("console.base_url and web.base_domain are both hortus.example.net")
  expect(problem({ console: "https://example.net" })).toContain("relay.example.net (relay.endpoint) is under example.net (console.base_url)")
  expect(problem({ endpoint: "relay.apps.example.net" })).toContain("relay.apps.example.net (relay.endpoint) is under apps.example.net (web.base_domain)")
  expect(problem({ web: "apps.hortus.example.net" })).toContain("apps.hortus.example.net (web.base_domain) is under hortus.example.net (console.base_url)")
  expect(problem({ endpoint: "example.net" })).toContain("is under example.net (relay.endpoint)")
  expect(parse({ endpoint: "notexample.net", console: "https://example.net", web: "myexample.net" }).success).toBe(true)
})

test("names are refused when adding _acme-challenge would make them longer than 253 bytes", () => {
  const longest = `${label}.${label}.${label}.${"b".repeat(45)}`
  expect(longest).toHaveLength(237)
  expect(problem({ console: `https://${longest}` })).toBe("")
  expect(problem({ web: longest })).toBe("")
  expect(problem({ console: `https://${longest}b` })).toContain("console.base_url")
  expect(problem({ web: `${longest}b` })).toContain("web.base_domain")
})

test("a web domain that ends in a number is refused only when the relay is on", () => {
  expect(problem({ web: "apps.1" })).toContain("the last part of web.base_domain can't be a number")
  expect(parse({ web: "apps.1", relay: { enabled: false } }).success).toBe(true)
  expect(parse({ console: "http://localhost:7443", web: null, endpoint: null, relay: { enabled: false } }).success).toBe(true)
})

test("the key pin and the CA's directory address are checked, and a broken address gives a message instead of a crash", () => {
  expect(parse({ relay: { spki_pin: "AB".repeat(32) } }).data!.relay.spki_pin).toBe("ab".repeat(32))
  expect(problem({ relay: { spki_pin: "ab:cd" } })).toContain("64 hexadecimal digits")
  expect(problem({ relay: { acme: { directory_url: "http://ca.example/dir" } } })).toContain("relay.acme.directory_url must be the https:// address")
  expect(problem({ console: "nonsense" })).toBe("console.base_url must start with http:// or https://.")
})
