import { randomBytes } from "node:crypto"
import { expect, test } from "vitest"

import { generateEd25519, parsePublicKey } from "../src/daemon/ssh/keys.ts"

test("pasting a PuTTY private key file (.ppk) is refused with a warning that it is a private key", () => {
  const blob = generateEd25519().public.split(" ")[1]!
  const lines = (text: string) => text.match(/.{1,64}/g)!
  const ppk = [
    "PuTTY-User-Key-File-3: ssh-ed25519",
    "Encryption: none",
    "Comment: eddsa-key-20261204",
    `Public-Lines: ${lines(blob).length}`,
    ...lines(blob),
    "Private-Lines: 1",
    randomBytes(36).toString("base64"),
    `Private-MAC: ${randomBytes(32).toString("hex")}`,
  ].join("\r\n")
  expect(() => parsePublicKey(ppk)).toThrow(/private key/i)
})
