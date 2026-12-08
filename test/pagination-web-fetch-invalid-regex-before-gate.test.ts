import { expect, test } from "vitest"

import { client } from "./client.ts"
import { engineWorld, say, serve, use } from "./engine-helpers.ts"

test("web_fetch rejects an invalid regex pattern before running safety checks or making an HTTP request", async () => {
  let fetches = 0
  const w = engineWorld([use(["web_fetch", { url: "http://151.101.1.1/doc", pattern: "(" }]), say("Fixed.")])
  await client(w.ctx, w.alice).json("PATCH", `/api/workspaces/${w.teamWs}`, { alwaysEnableSafetyChecks: true })
  await serve(w.ctx, (_req, res) => {
    fetches++
    res.writeHead(200, { "content-type": "text/plain" }).end("hello")
  })

  const id = await w.start({ text: "search docs" })
  const result = (await w.events(id)).find((e) => e.kind === "tool_result") as { isError: boolean; invalid?: boolean; refused?: boolean; output: string }

  expect(result).toMatchObject({ isError: true, refused: true, invalid: true })
  expect(result.output).toMatch(/regular expression/i)
  expect(w.llm.safety).toHaveLength(0)
  expect(fetches).toBe(0)
})
