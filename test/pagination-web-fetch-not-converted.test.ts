import { expect, test } from "vitest"

import { engineWorld, say, serve, use } from "./engine-helpers.ts"

test("web_fetch with pattern or prompt reports the HTML conversion notice when HTML cannot be converted instead of searching or summarizing the placeholder", async () => {
  const w = engineWorld([
    use(["web_fetch", { url: "http://151.101.1.1/deep.html", pattern: "install" }]),
    use(["web_fetch", { url: "http://151.101.1.1/deep.html", pattern: "HTML" }]),
    use(["web_fetch", { url: "http://151.101.1.1/deep.html", prompt: "What are the install steps?" }]),
    say("Done."),
  ])
  const deepHtml = `<!doctype html><html><body>${"<div>".repeat(30_000)}install${"</div>".repeat(30_000)}</body></html>`
  await serve(w.ctx, (_req, res) => res.writeHead(200, { "content-type": "text/html" }).end(deepHtml))

  const id = await w.start({ text: "check http://151.101.1.1/deep.html" })
  const results = (await w.events(id)).filter((e) => e.kind === "tool_result") as { output: string }[]

  expect(results[0]!.output).toContain("HTML could not be turned into text")
  expect(results[0]!.output).not.toContain("No lines matched")
  expect(results[1]!.output).toContain("HTML could not be turned into text")
  expect(results[2]!.output).toContain("HTML could not be turned into text")
  expect(w.llm.extractions).toHaveLength(0)
})
