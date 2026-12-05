import { expect, test } from "vitest"

import type { LlmCall } from "../src/daemon/llm/index.ts"
import { PAGE_BYTES } from "../src/shared/exec.ts"
import { engineWorld, say, serve, use } from "./engine-helpers.ts"
import { envCredential } from "./helpers.ts"

const SECRET = "deploy-TOKEN-secret-value"

test("web_fetch pattern scrubs approved secrets before 500-char excerpting so no partial secret leaks", async () => {
  const w = engineWorld([])
  const credential = envCredential(w.ctx, w.alice, `group:${w.team}`, "deploy")
  w.enable("credential", credential)
  const piSeen: LlmCall[] = []
  const origLlm = w.ctx.llm
  w.ctx.llm = async (call) => {
    if (call.role === "pi_detector") piSeen.push(call)
    return origLlm(call)
  }

  const line = `${"a".repeat(1000)}apiUrl:"https://api.example.com",${"b".repeat(340)}apiKey:"${SECRET}",${"c".repeat(1000)}\n`
  await serve(w.ctx, (_req, res) => res.writeHead(200, { "content-type": "text/plain" }).end(line))

  w.llm.script.push(use(["web_fetch", { url: "http://151.101.1.1/bundle.js", pattern: "apiUrl" }]), say("Done."))
  const id = await w.start({ text: "check bundle", entryMode: "direct_execution", credentialIds: [credential] })

  const output = String((await w.events(id)).find((e) => e.kind === "tool_result")!.output)
  expect(output).toContain("apiUrl")
  expect(output).not.toContain(SECRET.slice(0, 12))
  expect(JSON.stringify(piSeen)).not.toContain(SECRET.slice(0, 12))
  expect(JSON.stringify(w.llm.calls[1]!.messages)).not.toContain(SECRET.slice(0, 12))
})

test("web_fetch pattern does not act as a regex oracle against unscrubbed approved secrets", async () => {
  const w = engineWorld([])
  const credential = envCredential(w.ctx, w.alice, `group:${w.team}`, "deploy")
  w.enable("credential", credential)

  await serve(w.ctx, (_req, res) => res.writeHead(200, { "content-type": "text/plain" }).end(`config: ${SECRET}\n`))

  w.llm.script.push(use(["web_fetch", { url: "http://151.101.1.1/config", pattern: "deploy-TOKEN-s" }]), say("Done."))
  const id = await w.start({ text: "check config", entryMode: "direct_execution", credentialIds: [credential] })

  const output = String((await w.events(id)).find((e) => e.kind === "tool_result")!.output)
  expect(output).toContain("No lines matched")
})

test("web_fetch pagination scrubs approved secrets before 20 KB single-line truncation", async () => {
  const w = engineWorld([])
  const credential = envCredential(w.ctx, w.alice, `group:${w.team}`, "deploy")
  w.enable("credential", credential)

  const cutAt = PAGE_BYTES - 7 - 64
  await serve(w.ctx, (_req, res) => res.writeHead(200, { "content-type": "text/plain" }).end(`${"a".repeat(cutAt - 12)}${SECRET}${"b".repeat(5000)}\n`))

  w.llm.script.push(use(["web_fetch", { url: "http://151.101.1.1/minified.txt" }]), say("Done."))
  const id = await w.start({ text: "read page", entryMode: "direct_execution", credentialIds: [credential] })

  const output = String((await w.events(id)).find((e) => e.kind === "tool_result")!.output)
  expect(output).not.toContain(SECRET.slice(0, 12))
  expect(JSON.stringify(w.llm.calls[1]!.messages)).not.toContain(SECRET.slice(0, 12))
})
