import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, expect, test } from "vitest"

import { configSchema, loadConfig } from "../src/daemon/config.ts"
import { resolvePaths } from "../src/daemon/paths.ts"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function home(config: string) {
  const base = join(import.meta.dirname, "../.tmp")
  mkdirSync(base, { recursive: true })
  const dir = mkdtempSync(join(base, "cfg-"))
  roots.push(dir)
  writeFileSync(join(dir, "hortusd.json"), config)
  return resolvePaths(dir)
}

test("a console.base_url without http:// or https:// is refused at startup", () => {
  // "localhost:7443" parses as a URL with scheme "localhost:", whose origin is "null": hortusd starts, but every
  // sign-in is then refused with "Cross-site request blocked." and passkeys get an empty RP ID.
  expect(() => configSchema.parse({ console: { base_url: "localhost:7443" } })).toThrow()
})

test("a malformed hortusd.json is reported with the file's path", () => {
  const paths = home('{"console": {"listen": "127.0.0.1:7443",}}')
  expect(() => loadConfig(paths)).toThrow(paths.config)
})

test("an invalid setting in hortusd.json is reported as a readable sentence naming the setting, not a JSON dump", () => {
  const paths = home('{"console": {"trust_proxy": "yes"}}')
  let message = ""
  try {
    loadConfig(paths)
  } catch (e) {
    message = (e as Error).message
  }
  expect(message).toContain("console.trust_proxy")
  expect(message).not.toMatch(/^\s*\[/)
})
