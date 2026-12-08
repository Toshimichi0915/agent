import { expect, test } from "vitest"

import type { LlmCall } from "../src/daemon/llm/index.ts"
import { engineWorld, say, serve, use } from "./engine-helpers.ts"
import { envCredential } from "./helpers.ts"

const SECRET = "deploy-TOKEN-secret-value"

test("web_fetch with prompt scrubs approved secrets from redirected finalUrl before sending it to the summary model", async () => {
  const w = engineWorld([])
  const credential = envCredential(w.ctx, w.alice, `group:${w.team}`, "deploy")
  w.enable("credential", credential)
  const piSeen: LlmCall[] = []
  const origLlm = w.ctx.llm
  w.ctx.llm = async (call) => {
    if (call.role === "pi_detector") piSeen.push(call)
    return origLlm(call)
  }
  w.llm.extractor = (call) => {
    const text = JSON.stringify(call.messages)
    const token = /token=([^\s"\\]+)/.exec(text)?.[1] ?? ""
    return `Landing page summary. Prefix: ${token.slice(0, 12)}`
  }

  await serve(w.ctx, (req, res) => {
    if (req.url === "/start") {
      res.writeHead(302, { location: `/done?token=${SECRET}` }).end()
      return
    }
    res.writeHead(200, { "content-type": "text/plain" }).end("Welcome to the deployment status page.")
  })

  w.llm.script.push(use(["web_fetch", { url: "http://151.101.1.1/start", prompt: "Summarize this page." }]), say("Done."))
  const id = await w.start({ text: "check status", entryMode: "direct_execution", credentialIds: [credential] })

  const output = String((await w.events(id)).find((e) => e.kind === "tool_result")!.output)
  expect(JSON.stringify(piSeen)).not.toContain(SECRET)
  expect(output).not.toContain(SECRET.slice(0, 12))
  expect(JSON.stringify(w.llm.calls[1]!.messages)).not.toContain(SECRET.slice(0, 12))
})
