import { spawnSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { generateEd25519, hostKey, parsePublicKey } from "../src/daemon/ssh/keys.ts"
import { MAX_SSH_KEYS } from "../src/shared/model.ts"
import { client } from "./client.ts"
import { testContext, world } from "./helpers.ts"
import { addKey } from "./ssh-helpers.ts"

const keygen = (type: string, bits?: number) => {
  const dir = testContext().paths.home
  const file = join(dir, `key-${type}-${bits ?? ""}`)
  spawnSync("ssh-keygen", ["-q", "-t", type, ...(bits ? ["-b", String(bits)] : []), "-N", "", "-C", "me@laptop", "-f", file])
  return { public: readFileSync(`${file}.pub`, "utf8"), private: readFileSync(file, "utf8") }
}

test("Ed25519, ECDSA and 2048-bit RSA public keys are accepted with the fingerprint ssh-keygen shows", () => {
  for (const [type, bits] of [["ed25519"], ["ecdsa", 384], ["rsa", 2048]] as const) {
    const pair = keygen(type, bits)
    const key = parsePublicKey(pair.public)
    const shown = spawnSync("ssh-keygen", ["-lf", "-"], { input: pair.public, encoding: "utf8" }).stdout.split(" ")[1]
    expect(key.fingerprint).toBe(shown)
    expect(key.comment).toBe("me@laptop")
  }
})

test.each([
  ["", "Paste your public key."],
  ["-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----", "That is a private key."],
  ["ssh-dss AAAAB3NzaC1kc3MAAACBAP", "DSA keys are no longer considered safe."],
  ['from="10.0.0.1" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMd', "Remove the options before the key type"],
  ["hello world", "This doesn't look like an SSH public key."],
  ["ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMd", "The key is incomplete or damaged."],
  ["sk-ssh-ed25519@openssh.com AAAAGnNrLXNzaC1lZDI1NTE5QG9wZW5zc2guY29t", "security-key"],
])("a pasted key %j is refused with advice", (text, advice) => {
  expect(() => parsePublicKey(text)).toThrow(advice)
})

test("RSA keys shorter than 2048 bits are refused", () => {
  expect(() => parsePublicKey(keygen("rsa", 1024).public)).toThrow("at least 2048 bits")
})

test("generated Ed25519 keys are always well formed, unlike the ssh2 generator they wrap", () => {
  for (let i = 0; i < 1500; i++) expect(() => parsePublicKey(generateEd25519().public)).not.toThrow()
})

test("the SSH host key is created once and kept across restarts", () => {
  const ctx = testContext()
  const first = hostKey(ctx)
  expect(hostKey(ctx)).toEqual(first)
  expect(first.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/)
})

test("adding an SSH key needs a recent sign-in", async () => {
  const w = world()
  const alice = client(w.ctx, w.alice)
  w.ctx.db.run("UPDATE console_sessions SET created = ?", new Date(Date.now() - 11 * 60_000).toISOString())
  const res = await alice("POST", "/api/me/ssh-keys", { name: "laptop", publicKey: generateEd25519().public })
  expect(res.status).toBe(403)
  expect(((await res.json()) as { error: { code: string } }).error.code).toBe("reauth_required")
})

test("a key is named after its comment when no name is given, and shows in the owner's snapshot", async () => {
  const w = world()
  const alice = client(w.ctx, w.alice)
  await alice.json("POST", "/api/me/ssh-keys", { publicKey: `${generateEd25519().public} alice@desk` })
  const snapshot = await alice.json("GET", "/api/snapshot")
  expect(snapshot.sshKeys).toEqual([expect.objectContaining({ name: "alice@desk", type: "ssh-ed25519", userId: w.alice.id, lastUse: null })])
  expect((await client(w.ctx, w.bob).json("GET", "/api/snapshot")).sshKeys).toEqual([])
  expect((await client(w.ctx, w.root).json("GET", "/api/snapshot")).sshKeys).toHaveLength(1)
})

test("the same key can't be registered twice, even by another person", async () => {
  const w = world()
  const key = generateEd25519().public
  await client(w.ctx, w.alice).json("POST", "/api/me/ssh-keys", { name: "a", publicKey: key })
  expect((await client(w.ctx, w.bob)("POST", "/api/me/ssh-keys", { name: "b", publicKey: key })).status).toBe(409)
})

test(`a person can have at most ${MAX_SSH_KEYS} SSH keys`, async () => {
  const w = world()
  for (let i = 0; i < MAX_SSH_KEYS; i++) addKey(w.ctx, w.alice, `key ${i}`)
  const res = await client(w.ctx, w.alice)("POST", "/api/me/ssh-keys", { name: "one more", publicKey: generateEd25519().public })
  expect(res.status).toBe(409)
})

test("people delete their own keys, a System Admin can delete anyone's, and nobody else can", async () => {
  const w = world()
  const key = addKey(w.ctx, w.alice)
  expect((await client(w.ctx, w.bob)("DELETE", `/api/ssh-keys/${key.id}`)).status).toBe(404)
  expect((await client(w.ctx, w.root)("DELETE", `/api/ssh-keys/${key.id}`)).status).toBe(200)
  const own = addKey(w.ctx, w.alice)
  expect((await client(w.ctx, w.alice)("DELETE", `/api/ssh-keys/${own.id}`)).status).toBe(200)
  expect(w.ctx.db.get("SELECT 1 FROM user_ssh_keys")).toBeUndefined()
})

test("pasting two keys in the PuTTY (RFC 4716) format asks for one at a time", () => {
  const exported = ["ed25519", "ecdsa"].map((type) => {
    const file = join(testContext().paths.home, `${type}.pub`)
    writeFileSync(file, keygen(type).public)
    return spawnSync("ssh-keygen", ["-e", "-f", file], { encoding: "utf8" }).stdout
  })
  expect(exported[0]).toContain("---- BEGIN SSH2 PUBLIC KEY ----")
  expect(() => parsePublicKey(exported.join(""))).toThrow("Paste one key at a time.")
})
