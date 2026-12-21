import { createPrivateKey, createPublicKey, verify } from "node:crypto"
import { expect, test } from "vitest"

import {
  decodeControl,
  decodeFrame,
  decodePrelude,
  encodeControl,
  encodeFrame,
  encodePrelude,
  ProtocolViolation,
  type Frame,
  type Prelude,
} from "../src/daemon/relay/frames.ts"
import { domainProof, enrollMac, helloPayload, keyFingerprint, signHello, tokenId, tokenProof } from "../src/daemon/relay/identity.ts"

const SEED = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"
const PUBKEY = "A6EHv_POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg"
const PRELUDE = "010504cb007107c8220014626c6f672e64656d6f2e686f727475732e617070"
const HEARTBEAT = "31000000147b227473223a313736353138303830303030307d"

const hex = (text: string) => Buffer.from(text.replaceAll(" ", ""), "hex")
const u32 = (value: number) => value.toString(16).padStart(8, "0")
const frame = (type: string, stream: number, payload = "") => hex(`${type}${u32(stream)}${u32(payload.length / 2)}${payload}`)
const control = (type: string, json: string | Buffer) => {
  const body = Buffer.from(json as string)
  return Buffer.concat([hex(`${type}${u32(body.length)}`), body])
}
const refused = (bytes: Buffer) => expect(() => decodeFrame(bytes)).toThrow(ProtocolViolation)

test("the HELLO signature matches the protocol's test vector and verifies with the public key", () => {
  const privateKey = createPrivateKey({ key: hex(`302e020100300506032b657004220420${SEED}`), format: "der", type: "pkcs8" })
  const publicKey = createPublicKey(privateKey)
  const proof = {
    instanceId: "demo",
    relayId: "relay-tyo-01",
    nonce: Buffer.from("oKGio6SlpqeoqaqrrK2ur7CxsrO0tba3uLm6u7y9vr8", "base64url"),
    serverTime: 1765180800,
    connId: "c-0001",
    exporter: hex("c0c1c2c3c4c5c6c7c8c9cacbcccdcecfd0d1d2d3d4d5d6d7d8d9dadbdcdddedf"),
  }
  expect(publicKey.export({ format: "jwk" }).x).toBe(PUBKEY)
  expect(helloPayload(proof).toString("hex")).toBe(
    "6872702f312d617574680a64656d6f0a72656c61792d74796f2d30310aa0a1a2a3a4a5a6a7a8a9aaabacadaeafb0b1b2b3b4b5b6b7b8b9babbbcbdbebf0a00000000693685800a632d303030310ac0c1c2c3c4c5c6c7c8c9cacbcccdcecfd0d1d2d3d4d5d6d7d8d9dadbdcdddedf",
  )
  const signature = signHello(privateKey, proof)
  expect(signature).toBe("Uc7g71HqTzP1iYNAFWcNB_2DkXvOanzVzRsMlLZQ3vGNyabLKqMQ-wdIgmZ4_jmBnf47D6pg_gIuMOnjoT7DCw")
  expect(verify(null, helloPayload(proof), publicKey, Buffer.from(signature, "base64url"))).toBe(true)
})

test("the key fingerprint, the proof of domain ownership and the enrollment proofs match the protocol's test vectors", () => {
  const token = "hrp-example-token-000102030405060708090a0b0c0d0e0f"
  expect(keyFingerprint(PUBKEY)).toBe("5647-5aa7-5463-474c")
  expect(domainProof(PUBKEY, "mybrand.net")).toBe("hortus-verify=Ag5yEaayXy74fV8gI1ztdw")
  expect(tokenId(token)).toBe("j3GE_vl9m-eW9IyrO0CV0lHprKWJbrWe7s1aska_8FA")
  expect(tokenProof(token, PUBKEY)).toBe("KxPbTuiZKxkhSbSptR6C2IMWSnyQAuyPmY0YIi_4Lgk")
  expect(enrollMac(token, PUBKEY, Buffer.from('{"instance_id":"demo","console_host":"demo.hortus.me"}'))).toBe("Af85EoDwhi_WYxxMWrFVI0xYpacxlULH40p92fvQ5CE")
})

test("the prelude and the frames match the protocol's test vectors in both directions", () => {
  const prelude: Prelude = { purpose: "WEB_PUBLIC_HTTP", address: "203.0.113.7", port: 51234, name: "blog.demo.hortus.app" }
  expect(encodePrelude(prelude).toString("hex")).toBe(PRELUDE)
  expect(decodePrelude(hex(PRELUDE))).toEqual(prelude)

  const heartbeat = { type: "HEARTBEAT" as const, body: { ts: 1765180800000 } }
  expect(encodeControl(heartbeat).toString("hex")).toBe(HEARTBEAT)
  expect(decodeControl(hex(HEARTBEAT))).toEqual(heartbeat)

  const vectors: [string, Frame][] = [
    [`01 00000000 00000019 ${HEARTBEAT}`, { type: "CONTROL", control: heartbeat }],
    [`02 00000001 0000001f ${PRELUDE}`, { type: "STREAM_OPEN", stream: 1, prelude }],
    ["04 00000001 00000004 00010000", { type: "WINDOW_ADJUST", stream: 1, delta: 65536 }],
    ["06 00000001 00000002 0008", { type: "RESET", stream: 1, code: "ERR_SNI_MISMATCH" }],
  ]
  for (const [bytes, decoded] of vectors) {
    expect(encodeFrame(decoded).equals(hex(bytes)), decoded.type).toBe(true)
    expect(decodeFrame(hex(bytes))).toEqual(decoded)
  }
})

test("DATA and EOF survive encoding, and a message of the largest size is accepted", () => {
  const data = Buffer.alloc(65_536, 7)
  const message = encodeFrame({ type: "DATA", stream: 3, data })
  expect(message.length).toBe(65_545)
  expect(decodeFrame(message)).toEqual({ type: "DATA", stream: 3, data })
  expect(decodeFrame(encodeFrame({ type: "EOF", stream: 3 }))).toEqual({ type: "EOF", stream: 3 })
})

test("a message that is not exactly one well-formed frame is a protocol violation", () => {
  refused(Buffer.alloc(0))
  refused(hex("05 00000001 000000"))
  refused(hex("03 00000001 00000002 aa"))
  refused(hex("03 00000001 00000001 aabb"))
  refused(Buffer.concat([hex("03 00000001 00010001"), Buffer.alloc(65_537)]))
  refused(frame("00", 1))
  refused(frame("07", 1))
})

test("a CONTROL frame outside stream 0, and any other frame on stream 0 or an even stream, is a protocol violation", () => {
  refused(frame("01", 1, HEARTBEAT))
  for (const stream of [0, 2, 4_294_967_294]) {
    for (const [type, payload] of [
      ["02", PRELUDE],
      ["03", "aa"],
      ["04", "00000001"],
      ["05", ""],
      ["06", "0000"],
    ] as const) {
      refused(frame(type, stream, payload))
    }
  }
  expect(decodeFrame(frame("05", 4_294_967_295))).toEqual({ type: "EOF", stream: 4_294_967_295 })
})

test("a payload of the wrong length or a window change out of range is a protocol violation", () => {
  refused(frame("03", 1))
  refused(frame("04", 1, "000001"))
  refused(frame("04", 1, "0000000100"))
  refused(frame("04", 1, "00000000"))
  expect(decodeFrame(frame("04", 1, "00040000"))).toMatchObject({ delta: 262_144 })
  refused(frame("04", 1, "00040001"))
  refused(frame("05", 1, "00"))
  refused(frame("06", 1))
  refused(frame("06", 1, "00"))
  refused(frame("06", 1, "000000"))
})

test("a reset code the daemon doesn't know counts as a reset without an error", () => {
  expect(decodeFrame(frame("06", 1, "0009"))).toMatchObject({ code: "ERR_EDGE_BAD_GATEWAY" })
  expect(decodeFrame(frame("06", 1, "000a"))).toMatchObject({ code: "ERR_NO_ERROR" })
  expect(decodeFrame(frame("06", 1, "ffff"))).toMatchObject({ code: "ERR_NO_ERROR" })
})

test("a control frame needs a known type, the length it announces and a JSON object in valid UTF-8", () => {
  const broken = (bytes: Buffer) => expect(() => decodeControl(bytes)).toThrow(ProtocolViolation)
  broken(hex("31000000"))
  broken(hex("31 00000003 7b7d"))
  broken(hex("31 00000001 7b7d"))
  broken(hex("31 00000001 31"))
  broken(control("31", `{"a":"${"x".repeat(64_993)}"}`))
  broken(control("33", "{}"))
  for (const json of ["[]", "null", "12", '"x"', "{", "{}{}"]) broken(control("31", json))
  broken(control("31", Buffer.from([...Buffer.from('{"a":"'), 0xff, ...Buffer.from('"}')])))
  expect(decodeControl(control("31", ' { "ts" : 1 , "new" : null } '))).toEqual({ type: "HEARTBEAT", body: { ts: 1, new: null } })
  expect(decodeControl(control("31", `{"a":"${"x".repeat(64_992)}"}`)).body).toHaveProperty("a")
})

test("control messages are written without whitespace and escape only quotes, backslashes and control characters", () => {
  const json = encodeControl({ type: "GOAWAY", body: { code: "drained", message: 'a"\\\n<&>\u007f é', by_conn_id: undefined } }).subarray(5)
  expect(json.toString()).toBe('{"code":"drained","message":"a\\"\\\\\\n<&>\u007f é"}')
})

test("a prelude with an unknown version, purpose or address family, or the wrong length, is a protocol violation", () => {
  const broken = (bytes: string) => expect(() => decodePrelude(hex(bytes))).toThrow(ProtocolViolation)
  const rest = PRELUDE.slice(6)
  for (const head of ["000504", "020504", "010004", "010604", "010500", "010505"]) broken(head + rest)
  broken("")
  broken("0105")
  broken("010504cb0071")
  broken(PRELUDE.slice(0, -2))
  broken(`${PRELUDE}00`)
  broken("010504cb007107c8220000")
})

test("a prelude's server name must be a lowercase host name of at most 253 bytes", () => {
  const named = (name: string) => decodePrelude(encodePrelude({ purpose: "SSH_TLS", address: "203.0.113.7", port: 1, name }))
  const long = `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(61)}`
  expect(named(long).name).toBe(long)
  expect(encodePrelude({ purpose: "SSH_TLS", address: "2001:db8::1", port: 1, name: long })).toHaveLength(276)
  for (const name of [`${long}d`, "Demo.example", "demo.example.", "192.0.2.1", "a_b.example", "démo.example"]) {
    expect(() => named(name), name).toThrow(ProtocolViolation)
  }
})

test("IPv6 visitors keep their address, and IPv4-mapped ones are converted to IPv4", () => {
  const prelude: Prelude = { purpose: "CONSOLE_HTTP", address: "2001:db8::7", port: 443, name: "demo.example" }
  expect(decodePrelude(encodePrelude(prelude))).toEqual(prelude)
  const mapped = `010106${"0".repeat(20)}ffffcb007107c822000464656d6f`
  expect(decodePrelude(hex(mapped))).toEqual({ purpose: "CONSOLE_HTTP", address: "203.0.113.7", port: 51234, name: "demo" })
})
