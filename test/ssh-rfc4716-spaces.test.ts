import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join, resolve } from "node:path"
import { expect, test } from "vitest"

import { parsePublicKey } from "../src/daemon/ssh/keys.ts"

test("an RFC 4716 public key pasted with spaces at the ends of its lines is accepted", () => {
  mkdirSync(resolve(".tmp"), { recursive: true })
  const dir = mkdtempSync(resolve(".tmp", "rfc4716-"))
  try {
    const file = join(dir, "id_rsa")
    spawnSync("ssh-keygen", ["-q", "-t", "rsa", "-b", "2048", "-N", "", "-f", file])
    const exported = spawnSync("ssh-keygen", ["-e", "-f", `${file}.pub`], { encoding: "utf8" }).stdout
    const pasted = exported
      .split("\n")
      .map((line) => (line ? `${line}  ` : line))
      .join("\n")
    expect(parsePublicKey(pasted).line).toBe(readFileSync(`${file}.pub`, "utf8").split(" ").slice(0, 2).join(" "))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
