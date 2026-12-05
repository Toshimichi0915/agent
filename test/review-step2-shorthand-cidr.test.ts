import { writeFileSync } from "node:fs"
import { expect, test } from "vitest"

import { loadConfig } from "../src/daemon/config.ts"
import { normalizeCidrs } from "../src/daemon/core/workspaces.ts"
import { buildPolicy, check, zoneFor } from "../src/daemon/net/firewall.ts"
import { resolvePaths } from "../src/daemon/paths.ts"
import { tempDir } from "./review-step2-helpers.ts"

function load(network: object) {
  const paths = resolvePaths(tempDir("cfg-"))
  writeFileSync(paths.config, JSON.stringify({ network }))
  try {
    return loadConfig(paths)
  } catch {
    return null
  }
}

// ipaddr.js accepts inet_aton short forms: "52.95.110/24" parses as 52.95.0.110/24,
// "192.168.1/24" as 192.168.0.1/24, "172.16/12" as 172.0.0.16/12, "8.8.8" as 8.8.0.8.

test("a shorthand deny CIDR in hortusd.json is refused or denies the range the admin wrote (today it silently denies 52.95.0.0/24 and leaves 52.95.110.0/24 open)", () => {
  const config = load({ egress_deny_cidrs: ["52.95.110/24"] })
  if (config === null) return
  const policy = buildPolicy(config.network, new Set(), { allow: "global" })
  expect(check(policy, "52.95.110.7", 443)).toBe("denied")
  expect(check(policy, "52.95.0.7", 443)).toBe("allowed")
})

test("a shorthand DNS resolver in hortusd.json is refused instead of silently becoming another address", () => {
  const config = load({ dns_resolvers: ["8.8.8"] })
  expect(config?.network.dns_resolvers).toBeUndefined()
})

test("the Console's allow-list normalizer refuses a shorthand CIDR or keeps the range the admin wrote (today 192.168.1/24 becomes 192.168.0.1/24)", () => {
  let rules
  try {
    rules = normalizeCidrs([{ cidr: "192.168.1/24", ports: [8080] }])
  } catch {
    return
  }
  const policy = buildPolicy({ dns_resolvers: ["1.1.1.1"], internal_dns_zones: [], egress_deny_cidrs: [], egress_allow_cidrs: [] }, new Set(), {
    allow: "workspace",
    rules,
  })
  expect(check(policy, "192.168.1.10", 8080)).toBe("allowed")
  expect(check(policy, "192.168.0.10", 8080)).toBe("not_public")
})

test("an internal DNS zone the Console would refuse (trailing space) is refused in hortusd.json instead of silently sending internal names to the public resolvers", () => {
  const config = load({ internal_dns_zones: [{ zone: "corp.internal ", resolver: "10.0.0.53" }], egress_allow_cidrs: [{ cidr: "10.0.0.0/8" }] })
  if (config === null) return
  const policy = buildPolicy(config.network, new Set(), { allow: "global" })
  expect(zoneFor(policy, "git.corp.internal")).toBeDefined()
})
