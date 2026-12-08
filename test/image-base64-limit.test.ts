import { expect, test } from "vitest"

import { createUpload } from "../src/daemon/core/uploads.ts"
import { engineWorld, say } from "./engine-helpers.ts"

test("an attached image is only sent inline when its base64 payload fits the provider's 5 MB image limit", async () => {
  const w = engineWorld([say("I see it.")])
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64")
  // 4.5 MB on disk (under the raw-size check), about 6 MB once base64-encoded into the request.
  const data = Buffer.concat([png, Buffer.alloc(4.5 * 1024 * 1024 - png.length)])
  const upload = await createUpload(w.ctx, w.alice, w.teamWs, { filename: "big.png", mimeType: "image/png", data })
  await w.start({ text: "look", attachmentIds: [upload] })

  const blocks = w.llm.calls[0]!.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])) as { type: string; source?: { data: string } }[]
  for (const image of blocks.filter((b) => b.type === "image")) expect(image.source!.data.length).toBeLessThanOrEqual(5 * 1024 * 1024)
})
