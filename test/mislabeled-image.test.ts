import { expect, test } from "vitest"

import { createUpload } from "../src/daemon/core/uploads.ts"
import { engineWorld, say } from "./engine-helpers.ts"

test("an attachment whose declared image type does not match its bytes is not sent to the model as an image block", async () => {
  const w = engineWorld([say("I see it."), say("second answer")])
  // The browser declares image/png from the file extension; the bytes are a text file renamed to .png.
  const upload = await createUpload(w.ctx, w.alice, w.teamWs, {
    filename: "diagram.png",
    mimeType: "image/png",
    data: Buffer.from("this is not a PNG at all\n"),
  })
  const id = await w.start({ text: "look at this", attachmentIds: [upload] })
  await w.send(id, "and now?")

  // The provider rejects image blocks whose bytes are not a valid image of the declared media_type (HTTP 400),
  // and the user_msg is replayed on every later turn (even after a rollback), so the session could never
  // talk to the model again.
  for (const call of w.llm.calls) {
    const blocks = call.messages.flatMap((m) => (Array.isArray(m.content) ? m.content : [])) as {
      type: string
      source?: { media_type: string; data: string }
    }[]
    const images = blocks.filter((b) => b.type === "image")
    expect(images.map((b) => Buffer.from(b.source!.data, "base64").subarray(0, 8).toString("hex"))).not.toContain(Buffer.from("this is ").toString("hex"))
  }
})
