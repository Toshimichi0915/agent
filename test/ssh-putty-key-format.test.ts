import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import { expect, test } from "vitest"

import { parsePublicKey } from "../src/daemon/ssh/keys.ts"

test("a public key in the PuTTY (RFC 4716) format is accepted and stored as the one-line OpenSSH form", () => {
  mkdirSync(resolve(".tmp"), { recursive: true })
  const dir = mkdtempSync(resolve(".tmp", "putty-"))
  try {
    for (const type of ["ed25519", "ecdsa", "rsa"]) {
      const file = join(dir, `id_${type}`)
      spawnSync("ssh-keygen", ["-q", "-t", type, "-N", "", "-C", "me@windows", "-f", file])
      const exported = spawnSync("ssh-keygen", ["-e", "-f", `${file}.pub`], { encoding: "utf8" }).stdout
      expect(exported).toContain("---- BEGIN SSH2 PUBLIC KEY ----")
      const key = parsePublicKey(exported)
      expect(key.line).toBe(readFileSync(`${file}.pub`, "utf8").split(" ").slice(0, 2).join(" "))
      expect(key.comment).toMatch(/converted by/)
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
