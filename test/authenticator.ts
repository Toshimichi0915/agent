import { createHash, createSign, generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto"
import { encodeCBOR } from "@levischuck/tiny-cbor"

const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest()
const b64 = (data: Uint8Array) => Buffer.from(data).toString("base64url")

export class VirtualAuthenticator {
  private readonly origin: string
  private readonly rpId: string
  private readonly key: KeyObject
  private readonly publicJwk: { x: string; y: string }
  readonly credentialId = randomBytes(16)
  private counter = 0
  private userHandle = ""

  constructor(origin: string) {
    this.origin = origin
    this.rpId = new URL(origin).hostname
    const pair = generateKeyPairSync("ec", { namedCurve: "P-256" })
    this.key = pair.privateKey
    this.publicJwk = pair.publicKey.export({ format: "jwk" }) as { x: string; y: string }
  }

  private clientData(type: string, challenge: string) {
    return Buffer.from(JSON.stringify({ type, challenge, origin: this.origin, crossOrigin: false }))
  }

  private authData(flags: number, attested?: Buffer) {
    const count = Buffer.alloc(4)
    count.writeUInt32BE(++this.counter)
    return Buffer.concat([sha256(this.rpId), Buffer.from([flags]), count, attested ?? Buffer.alloc(0)])
  }

  create(options: { challenge: string; user: { id: string } }) {
    this.userHandle = options.user.id
    const cose = encodeCBOR(
      new Map<number, number | Uint8Array>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, Buffer.from(this.publicJwk.x, "base64url")],
        [-3, Buffer.from(this.publicJwk.y, "base64url")],
      ]),
    )
    const length = Buffer.alloc(2)
    length.writeUInt16BE(this.credentialId.length)
    const authData = this.authData(0x45, Buffer.concat([Buffer.alloc(16), length, this.credentialId, cose]))
    const attestationObject = encodeCBOR(
      new Map<string, unknown>([
        ["fmt", "none"],
        ["attStmt", new Map()],
        ["authData", new Uint8Array(authData)],
      ]) as never,
    )
    return {
      id: b64(this.credentialId),
      rawId: b64(this.credentialId),
      type: "public-key",
      response: {
        clientDataJSON: b64(this.clientData("webauthn.create", options.challenge)),
        attestationObject: b64(attestationObject),
        transports: ["internal"],
      },
      clientExtensionResults: {},
    }
  }

  get(options: { challenge: string }) {
    const clientDataJSON = this.clientData("webauthn.get", options.challenge)
    const authenticatorData = this.authData(0x05)
    const signature = createSign("SHA256")
      .update(Buffer.concat([authenticatorData, sha256(clientDataJSON)]))
      .sign(this.key)
    return {
      id: b64(this.credentialId),
      rawId: b64(this.credentialId),
      type: "public-key",
      response: { clientDataJSON: b64(clientDataJSON), authenticatorData: b64(authenticatorData), signature: b64(signature), userHandle: this.userHandle },
      clientExtensionResults: {},
    }
  }
}
