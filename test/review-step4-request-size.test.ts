import { randomBytes } from "node:crypto"
import sharp from "sharp"
import { expect, test } from "vitest"

import { VISION_MAX_BYTES } from "../src/daemon/core/vision.ts"
import { engineWorld, say, use } from "./engine-helpers.ts"

const MAX_REQUEST_BYTES = 32 * 1024 * 1024

test("screenshots that each pass the image checks never add up to a model request over the provider's 32 MB limit", async () => {
  const side = 1100
  const png = await sharp(randomBytes(side * side * 3), { raw: { width: side, height: side, channels: 3 } })
    .png({ compressionLevel: 0 })
    .toBuffer()
  expect(png.length).toBeLessThanOrEqual(VISION_MAX_BYTES)
  const shots = Array.from({ length: 8 }, () => use(["browser_screenshot", {}]))
  const w = engineWorld([...shots, say("Done.")], { browser: () => ({ text: "page", url: "https://example.com/", png: png.toString("base64") }) })
  w.ctx.db.run("UPDATE workspaces SET default_max_turns = 100 WHERE id = ?", w.teamWs)
  await w.start({ text: "take screenshots of this noisy page", entryMode: "direct_execution" })

  expect(w.llm.calls.length).toBe(9)
  const sizes = w.llm.calls.map((call) => Buffer.byteLength(JSON.stringify({ system: call.system, messages: call.messages, tools: call.tools })))
  expect(Math.max(...sizes)).toBeLessThanOrEqual(MAX_REQUEST_BYTES)
}, 60_000)
