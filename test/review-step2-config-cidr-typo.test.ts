import { writeFileSync } from "node:fs"
import { expect, test } from "vitest"

import { loadConfig } from "../src/daemon/config.ts"
import { buildPolicy } from "../src/daemon/net/firewall.ts"
import { resolvePaths } from "../src/daemon/paths.ts"
import { tempDir } from "./review-step2-helpers.ts"

function configWith(network: object) {
  const paths = resolvePaths(tempDir("cfg-"))
  writeFileSync(paths.config, JSON.stringify({ network }))
  return paths
}

const cases: [string, object, string][] = [
  ["a deny entry without its prefix length", { egress_deny_cidrs: ["203.0.113.7"] }, "203.0.113.7"],
  ["an allow entry with a typo", { egress_allow_cidrs: [{ cidr: "10.0.0.0/8 " }] }, "10.0.0.0/8"],
]

test.each(cases)("%s in hortusd.json is refused at startup instead of silently breaking every egress decision", (_name, network, shown) => {
  const paths = configWith(network)
  let config
  try {
    config = loadConfig(paths)
  } catch (error) {
    expect((error as Error).message).toContain(shown)
    return
  }
  // The daemon accepted the file: then every egress decision must still be possible.
  // Today buildPolicy throws, so every guest SYN / UDP datagram / DNS query is dropped
  // ("netstack: dropped a frame") and every host HTTP request fails, with no startup error.
  expect(() => buildPolicy(config.network, new Set(), { allow: "global" })).not.toThrow()
})
