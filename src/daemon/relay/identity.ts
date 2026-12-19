import { createHash, createHmac, generateKeyPairSync, sign, type KeyObject } from "node:crypto"

const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest()
const hmac = (token: string, data: string | Buffer) => createHmac("sha256", token).update(data).digest("base64url")
const bytes = (...parts: (string | Buffer)[]) => Buffer.concat(parts.map((part) => (typeof part === "string" ? Buffer.from(part) : part)))

export function newIdentity(): { publicKey: string; privateKey: Buffer } {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519")
  return { publicKey: publicKey.export({ format: "jwk" }).x!, privateKey: privateKey.export({ format: "der", type: "pkcs8" }) }
}

type HelloProof = { instanceId: string; relayId: string; nonce: Buffer; serverTime: number; connId: string; exporter: Buffer }

export function helloPayload({ instanceId, relayId, nonce, serverTime, connId, exporter }: HelloProof): Buffer {
  const time = Buffer.alloc(8)
  time.writeBigUInt64BE(BigInt(serverTime))
  return bytes(`hrp/1-auth\n${instanceId}\n${relayId}\n`, nonce, "\n", time, `\n${connId}\n`, exporter)
}

export const signHello = (privateKey: KeyObject, proof: HelloProof) => sign(null, helloPayload(proof), privateKey).toString("base64url")

export const keyFingerprint = (publicKey: string) => sha256(Buffer.from(publicKey, "base64url")).toString("hex", 0, 8).match(/.{4}/g)!.join("-")

export const domainProof = (publicKey: string, domain: string) =>
  `hortus-verify=${sha256(bytes("hortus-domain-verify/1\n", Buffer.from(publicKey, "base64url"), `\n${domain}`)).toString("base64url", 0, 16)}`

export const tokenId = (token: string) => sha256(token).toString("base64url")
export const tokenProof = (token: string, publicKey: string) => hmac(token, `hrp/1-enroll\n${publicKey}`)
export const enrollMac = (token: string, publicKey: string, body: Buffer) => hmac(token, bytes(`hrp/1-enroll-response\n${publicKey}\n`, body))
