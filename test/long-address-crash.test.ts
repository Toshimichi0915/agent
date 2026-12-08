import type { IncomingMessage, ServerResponse } from "node:http"
import { expect, test } from "vitest"

import { engineWorld, say, serve, use } from "./engine-helpers.ts"

test("a checked Plan page visit with a very long non-ASCII address goes to the safety check instead of stopping the session with an internal error", async () => {
  const w = engineWorld([use(["web_fetch", { url: `http://151.101.1.1/${"東".repeat(4000)}` }]), say("done")])
  await serve(w.ctx, (_req: IncomingMessage, res: ServerResponse) => res.writeHead(200, { "content-type": "text/plain" }).end("hello"))
  w.ctx.db.run("UPDATE workspaces SET always_enable_safety_checks = 1 WHERE id = ?", w.teamWs)
  w.llm.classifier = ["no"]
  const id = await w.start({ text: "research the topic" })

  expect(w.row(id)).toMatchObject({ status: "waiting", error: null })
  expect(w.llm.safety.map((call) => call.role)).toEqual(["classifier_stage1"])
  const result = (await w.events(id)).find((e) => e.kind === "tool_result")
  expect(result).toMatchObject({ kind: "tool_result", output: expect.stringMatching(/^hello$|^The server answered 431\.$/) })
})
