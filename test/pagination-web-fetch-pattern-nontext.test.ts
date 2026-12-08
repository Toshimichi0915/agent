import { expect, test } from "vitest"

import { engineWorld, say, serve, use } from "./engine-helpers.ts"

test("web_fetch with pattern on a non-text response reports the non-text notice instead of searching the placeholder", async () => {
  const w = engineWorld([
    use(["web_fetch", { url: "http://151.101.1.1/report.pdf", pattern: "revenue" }]),
    use(["web_fetch", { url: "http://151.101.1.1/report.pdf", pattern: "pdf" }]),
    say("Done."),
  ])
  await serve(w.ctx, (_req, res) => res.writeHead(200, { "content-type": "application/pdf" }).end(Buffer.from("%PDF-1.7")))

  const id = await w.start({ text: "check http://151.101.1.1/report.pdf" })
  const results = (await w.events(id)).filter((e) => e.kind === "tool_result") as { output: string }[]

  expect(results[0]!.output).toContain("application/pdf content: not shown")
  expect(results[0]!.output).not.toContain("No lines matched")
  expect(results[1]!.output).toContain("application/pdf content: not shown")
})
