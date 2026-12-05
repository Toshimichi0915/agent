import { deflateSync } from "node:zlib"
import { expect, test } from "vitest"

import { createUpload } from "../src/daemon/core/uploads.ts"
import { engineWorld, say } from "./engine-helpers.ts"

function crc32(data: Buffer): number {
  let crc = ~0
  for (const byte of data) {
    crc ^= byte
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
  }
  return ~crc >>> 0
}

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([length, body, crc])
}

// A 64x64 RGB PNG cut off in the middle of its IDAT chunk (a half-finished download, or an attachment
// someone posted on purpose). The signature and IHDR are intact, so a header sniffer accepts it.
function truncatedPng(): Buffer {
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(64, 0)
  ihdr.writeUInt32BE(64, 4)
  ihdr[8] = 8
  ihdr[9] = 2
  const raw = Buffer.alloc(64 * (1 + 64 * 3), 0x7f)
  const full = Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))])
  return full.subarray(0, 8 + 25 + 20)
}

test("an image whose header is valid but whose body is cut off is not replayed to the model as an image block", async () => {
  const w = engineWorld([say("I see it."), say("second answer")])
  const upload = await createUpload(w.ctx, w.alice, w.teamWs, { filename: "chart.png", mimeType: "image/png", data: truncatedPng() })
  const id = await w.start({ text: "look at this", attachmentIds: [upload] })
  await w.send(id, "and now?")

  // The provider decodes images and answers 400 "Could not process image" for an undecodable one; the user_msg
  // is replayed on every later turn (and into compaction), so the session can never talk to the model again.
  const images = w.llm.calls
    .at(-1)!
    .messages.flatMap((m) => (Array.isArray(m.content) ? m.content : []))
    .filter((b) => b.type === "image")
  expect(images).toEqual([])
})
