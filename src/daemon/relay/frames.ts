import ipaddr from "ipaddr.js"

import { hostName } from "./grammar.ts"

const MAX_JSON = 65_000
const MAX_PAYLOAD = 65_536
const MAX_WINDOW = 262_144
const FRAME_HEADER = 9
const CONTROL_HEADER = 5
const PRELUDE_VERSION = 1

const FRAME_TYPES = { CONTROL: 0x01, STREAM_OPEN: 0x02, DATA: 0x03, WINDOW_ADJUST: 0x04, EOF: 0x05, RESET: 0x06 }

const CONTROL_TYPES = {
  AUTH_CHALLENGE: 0x10,
  HELLO: 0x11,
  AUTH_OK: 0x12,
  AUTH_ERROR: 0x13,
  SYNC_ROUTES: 0x20,
  SYNC_ROUTES_ACK: 0x21,
  PLAN_UPDATE: 0x22,
  ACME_DNS01_SET: 0x23,
  ACME_DNS01_ACK: 0x24,
  ACME_DNS01_CLEAR: 0x25,
  ACME_DNS01_CLEAR_ACK: 0x26,
  CACHE_PURGE: 0x27,
  CACHE_PURGE_ACK: 0x28,
  CUSTOM_DOMAIN_VERIFY: 0x29,
  CUSTOM_DOMAIN_VERIFY_ACK: 0x2a,
  EDGE_TLS_STATUS: 0x2b,
  DRAIN: 0x30,
  HEARTBEAT: 0x31,
  HEARTBEAT_ACK: 0x32,
  GOAWAY: 0x40,
}
export type ControlType = keyof typeof CONTROL_TYPES

const PURPOSES = { CONSOLE_HTTP: 0x01, WEB_HTTP: 0x02, ACME_TLS: 0x03, SSH_TLS: 0x04, WEB_PUBLIC_HTTP: 0x05 }
export type Purpose = keyof typeof PURPOSES

const RESET_CODES = {
  ERR_NO_ERROR: 0x0000,
  ERR_PROTOCOL_VIOLATION: 0x0001,
  ERR_ROUTE_REMOVED: 0x0002,
  ERR_QUOTA_EXCEEDED: 0x0003,
  ERR_LOCAL_UNAVAILABLE: 0x0004,
  ERR_HANDSHAKE_TIMEOUT: 0x0005,
  ERR_DRAIN_EXPIRED: 0x0006,
  ERR_SITE_BLOCKED: 0x0007,
  ERR_SNI_MISMATCH: 0x0008,
  ERR_EDGE_BAD_GATEWAY: 0x0009,
}
export type ResetCode = keyof typeof RESET_CODES

export type Prelude = { purpose: Purpose; address: string; port: number; name: string }
export type ControlFrame = { type: ControlType; body: object }
export type Frame =
  | { type: "CONTROL"; control: ControlFrame }
  | { type: "STREAM_OPEN"; stream: number; prelude: Prelude }
  | { type: "DATA"; stream: number; data: Buffer }
  | { type: "WINDOW_ADJUST"; stream: number; delta: number }
  | { type: "EOF"; stream: number }
  | { type: "RESET"; stream: number; code: ResetCode }

export class ProtocolViolation extends Error {}

function must(rule: boolean, broken: string): asserts rule {
  if (!rule) throw new ProtocolViolation(broken)
}

const nameOf = <T extends string>(codes: Record<T, number>, value: number) => (Object.keys(codes) as T[]).find((name) => codes[name] === value)

function parseJson(bytes: Buffer): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
  } catch (error) {
    throw new ProtocolViolation("a control frame doesn't hold valid JSON", { cause: error })
  }
}

export function encodeControl({ type, body }: ControlFrame): Buffer {
  const json = Buffer.from(JSON.stringify(body))
  const header = Buffer.alloc(CONTROL_HEADER)
  header.writeUInt8(CONTROL_TYPES[type], 0)
  header.writeUInt32BE(json.length, 1)
  return Buffer.concat([header, json])
}

export function decodeControl(bytes: Buffer): ControlFrame {
  must(bytes.length >= CONTROL_HEADER, "a control frame is shorter than its header")
  const length = bytes.readUInt32BE(1)
  must(length >= 2 && length <= MAX_JSON, `a control frame announces ${length} bytes of JSON`)
  must(bytes.length === CONTROL_HEADER + length, "a control frame is longer or shorter than it says")
  const type = nameOf(CONTROL_TYPES, bytes.readUInt8(0))
  must(type !== undefined, `unknown control message type 0x${bytes.readUInt8(0).toString(16)}`)
  const body = parseJson(bytes.subarray(CONTROL_HEADER))
  must(typeof body === "object" && body !== null && !Array.isArray(body), `${type} doesn't hold a JSON object`)
  return { type, body }
}

export function encodePrelude({ purpose, address, port, name }: Prelude): Buffer {
  const ip = ipaddr.process(address).toByteArray()
  const tail = Buffer.alloc(4)
  tail.writeUInt16BE(port, 0)
  tail.writeUInt16BE(name.length, 2)
  return Buffer.concat([Buffer.from([PRELUDE_VERSION, PURPOSES[purpose], ip.length === 4 ? 4 : 6, ...ip]), tail, Buffer.from(name, "latin1")])
}

export function decodePrelude(bytes: Buffer): Prelude {
  must(bytes.length >= 3, "a prelude is cut short")
  const [version, purposeCode, family] = bytes
  must(version === PRELUDE_VERSION, `unknown prelude version ${version}`)
  const purpose = nameOf(PURPOSES, purposeCode!)
  must(purpose !== undefined, `unknown stream purpose ${purposeCode}`)
  must(family === 4 || family === 6, `unknown address family ${family}`)
  const portAt = 3 + (family === 4 ? 4 : 16)
  const nameAt = portAt + 4
  must(bytes.length >= nameAt, "a prelude is cut short")
  must(bytes.length === nameAt + bytes.readUInt16BE(portAt + 2), "a prelude is longer or shorter than it says")
  const name = bytes.toString("latin1", nameAt)
  must(hostName.safeParse(name).success, "a prelude's server name is not a lowercase host name")
  const address = ipaddr.process(ipaddr.fromByteArray([...bytes.subarray(3, portAt)]).toString()).toString()
  return { purpose, address, port: bytes.readUInt16BE(portAt), name }
}

function payloadOf(frame: Frame): Buffer {
  switch (frame.type) {
    case "CONTROL":
      return encodeControl(frame.control)
    case "STREAM_OPEN":
      return encodePrelude(frame.prelude)
    case "DATA":
      return frame.data
    case "WINDOW_ADJUST": {
      const payload = Buffer.alloc(4)
      payload.writeUInt32BE(frame.delta)
      return payload
    }
    case "EOF":
      return Buffer.alloc(0)
    case "RESET": {
      const payload = Buffer.alloc(2)
      payload.writeUInt16BE(RESET_CODES[frame.code])
      return payload
    }
  }
}

export function encodeFrame(frame: Frame): Buffer {
  const payload = payloadOf(frame)
  const header = Buffer.alloc(FRAME_HEADER)
  header.writeUInt8(FRAME_TYPES[frame.type], 0)
  header.writeUInt32BE(frame.type === "CONTROL" ? 0 : frame.stream, 1)
  header.writeUInt32BE(payload.length, 5)
  return Buffer.concat([header, payload])
}

export function decodeFrame(message: Buffer): Frame {
  must(message.length >= FRAME_HEADER, "a frame is shorter than its header")
  const stream = message.readUInt32BE(1)
  const length = message.readUInt32BE(5)
  const payload = message.subarray(FRAME_HEADER)
  must(length <= MAX_PAYLOAD && payload.length === length, "a frame is too long, or longer or shorter than it says")
  const type = nameOf(FRAME_TYPES, message.readUInt8(0))
  must(type !== undefined, `unknown frame type 0x${message.readUInt8(0).toString(16)}`)
  must(type === "CONTROL" ? stream === 0 : stream % 2 === 1, `a ${type} frame on stream ${stream}`)
  switch (type) {
    case "CONTROL":
      return { type, control: decodeControl(payload) }
    case "STREAM_OPEN":
      return { type, stream, prelude: decodePrelude(payload) }
    case "DATA":
      must(length > 0, "an empty DATA frame")
      return { type, stream, data: payload }
    case "WINDOW_ADJUST": {
      const delta = length === 4 ? payload.readUInt32BE(0) : 0
      must(delta >= 1 && delta <= MAX_WINDOW, "a WINDOW_ADJUST frame without a valid amount")
      return { type, stream, delta }
    }
    case "EOF":
      must(length === 0, "an EOF frame with a payload")
      return { type, stream }
    case "RESET":
      must(length === 2, "a RESET frame without a code")
      return { type, stream, code: nameOf(RESET_CODES, payload.readUInt16BE(0)) ?? "ERR_NO_ERROR" }
  }
}
