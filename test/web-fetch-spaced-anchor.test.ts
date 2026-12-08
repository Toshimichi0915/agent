import { expect, test } from "vitest"

import { engineWorld, say, serve, use } from "./engine-helpers.ts"

test("web_fetch leaves a link to a section of the same page out even when its href has spaces around it", async () => {
  const w = engineWorld([use(["web_fetch", { url: "http://151.101.1.1/guide" }]), say("Read it.")])
  await serve(w.ctx, (_req, res) =>
    res.writeHead(200, { "content-type": "text/html" }).end(`<html><body><a href=" #install ">Install</a> <a href="#usage">Usage</a></body></html>`),
  )
  const id = await w.start({ text: "read http://151.101.1.1/guide" })
  const { output } = (await w.events(id)).find((e) => e.kind === "tool_result") as { output: string }
  expect(output).toBe("     1\tInstall Usage")
})
