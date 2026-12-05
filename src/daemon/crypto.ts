import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto"
import { chmodSync, closeSync, existsSync, fsyncSync, linkSync, openSync, readFileSync, statSync, unlinkSync, writeSync } from "node:fs"
import { dirname } from "node:path"

export function loadOrCreateMasterKey(path: string, create = true): Buffer {
  if (!existsSync(path)) {
    if (!create)
      throw new Error(
        `${path} is missing, but this home already has a database whose secrets were encrypted with it. Restore the key file, or point HORTUS_HOME at a fresh directory.`,
      )
    const temp = `${path}.${process.pid}.tmp`
    const fd = openSync(temp, "w", 0o600)
    writeSync(fd, randomBytes(32))
    fsyncSync(fd)
    closeSync(fd)
    try {
      linkSync(temp, path)
    } finally {
      unlinkSync(temp)
    }
    const dir = openSync(dirname(path), "r")
    fsyncSync(dir)
    closeSync(dir)
  }
  if (statSync(path).mode & 0o077) chmodSync(path, 0o600)
  const key = readFileSync(path)
  if (key.length !== 32) throw new Error(`${path} must contain exactly 32 bytes`)
  return key
}

export function seal(key: Buffer, plaintext: string | Buffer): Buffer {
  const nonce = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", key, nonce)
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()])
  return Buffer.concat([nonce, body, cipher.getAuthTag()])
}

export function open(key: Buffer, blob: Buffer): Buffer {
  const decipher = createDecipheriv("aes-256-gcm", key, blob.subarray(0, 12))
  decipher.setAuthTag(blob.subarray(blob.length - 16))
  return Buffer.concat([decipher.update(blob.subarray(12, blob.length - 16)), decipher.final()])
}

export const sealJson = (key: Buffer, value: unknown) => seal(key, JSON.stringify(value))
export const openJson = <T>(key: Buffer, blob: Buffer): T => JSON.parse(open(key, blob).toString("utf8")) as T

export const sha256hex = (s: string | Buffer) => createHash("sha256").update(s).digest("hex")
export const randomToken = (bytes = 32) => randomBytes(bytes).toString("base64url")
export const newId = (prefix: string) => `${prefix}_${randomBytes(9).toString("base64url").replace(/[-_]/g, "x")}`
export const nowIso = () => new Date().toISOString()
