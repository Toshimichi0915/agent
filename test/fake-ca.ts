import "reflect-metadata"

import { createHash, randomBytes, type webcrypto } from "node:crypto"
import {
  BasicConstraintsExtension,
  ExtendedKeyUsage,
  ExtendedKeyUsageExtension,
  KeyUsageFlags,
  KeyUsagesExtension,
  PemConverter,
  SubjectAlternativeNameExtension,
  X509CertificateGenerator,
  type PublicKeyType,
  type X509Certificate,
} from "@peculiar/x509"

const RSA = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256", publicExponent: new Uint8Array([1, 0, 1]) }
const ALGORITHMS = {
  "P-384": { name: "ECDSA", namedCurve: "P-384", hash: "SHA-384" },
  "P-256": { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" },
  "RSA-2048": { ...RSA, modulusLength: 2048 },
  "RSA-3072": { ...RSA, modulusLength: 3072 },
}
const VALID = { notBefore: new Date("2025-01-01T00:00:00Z"), notAfter: new Date("2099-01-01T00:00:00Z") }

const newKeys = (algorithm: keyof typeof ALGORITHMS = "P-384") =>
  crypto.subtle.generateKey(ALGORITHMS[algorithm], true, ["sign", "verify"]) as Promise<webcrypto.CryptoKeyPair>
const serialNumber = () => `01${randomBytes(15).toString("hex")}`

type Validity = typeof VALID
type Signer = { keys: webcrypto.CryptoKeyPair; certificate: X509Certificate; algorithm: keyof typeof ALGORITHMS }
export type Issued = { key: string; cert: string; pin: string }
export type FakeCa = Signer & {
  cert: string
  issue(name: string, validity?: Partial<Validity>): Promise<Issued>
  certify(name: string, publicKey: PublicKeyType, validity?: Partial<Validity>): Promise<string>
}

export async function createFakeCa(name = "Fake CA", algorithm: keyof typeof ALGORITHMS = "P-384", parent?: Signer): Promise<FakeCa> {
  const keys = await newKeys(algorithm)
  const certificate = await X509CertificateGenerator.create({
    ...VALID,
    serialNumber: serialNumber(),
    subject: `CN=${name}`,
    issuer: parent?.certificate.subject ?? `CN=${name}`,
    publicKey: keys.publicKey,
    signingKey: (parent?.keys ?? keys).privateKey,
    signingAlgorithm: ALGORITHMS[parent?.algorithm ?? algorithm],
    extensions: [new BasicConstraintsExtension(true, undefined, true), new KeyUsagesExtension(KeyUsageFlags.keyCertSign | KeyUsageFlags.cRLSign, true)],
  })
  const certify: FakeCa["certify"] = async (host, publicKey, validity) => {
    const leaf = await X509CertificateGenerator.create({
      ...VALID,
      ...validity,
      serialNumber: serialNumber(),
      subject: `CN=${host}`,
      issuer: certificate.subject,
      publicKey,
      signingKey: keys.privateKey,
      signingAlgorithm: ALGORITHMS[algorithm],
      extensions: [new SubjectAlternativeNameExtension([{ type: "dns", value: host }]), new ExtendedKeyUsageExtension([ExtendedKeyUsage.serverAuth])],
    })
    return `${leaf.toString("pem")}\n${certificate.toString("pem")}\n`
  }
  return {
    keys,
    certificate,
    algorithm,
    cert: certificate.toString("pem"),
    certify,
    async issue(host, validity) {
      const leaf = await newKeys()
      return {
        key: PemConverter.encode(await crypto.subtle.exportKey("pkcs8", leaf.privateKey), "PRIVATE KEY"),
        cert: await certify(host, leaf.publicKey, validity),
        pin: createHash("sha256")
          .update(Buffer.from(await crypto.subtle.exportKey("spki", leaf.publicKey)))
          .digest("hex"),
      }
    },
  }
}
