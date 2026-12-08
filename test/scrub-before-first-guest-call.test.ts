import { createServer } from "node:http"
import type { AddressInfo } from "node:net"
import { afterEach, expect, test } from "vitest"

import { engineWorld, say, use } from "./engine-helpers.ts"
import { envCredential } from "./helpers.ts"

const closers: (() => void)[] = []
afterEach(() => {
  for (const close of closers.splice(0)) close()
})

test("an approved credential's secret is redacted even when a host tool shows it before the first VM call of the session", async () => {
  const w = engineWorld([], { bash: () => ({ exitCode: 0, signal: null, timedOut: false, output: "ok", omittedBytes: 0 }) })
  const credential = envCredential(w.ctx, w.alice, `group:${w.team}`, "deploy")
  w.enable("credential", credential)
  const secret = "deploy-TOKEN-secret-value"

  // An internal admin page that lists the API keys in use (a dashboard, a CI settings page, ...).
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" })
    res.end(`active keys:\n${secret}\n`)
  })
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  closers.push(() => server.close())
  const { port } = server.address() as AddressInfo
  w.ctx.runtime.egressOverrides = { route: () => ({ host: "127.0.0.1", port }) }

  w.llm.script.push(use(["web_fetch", { url: "http://151.101.1.1/keys" }]), use(["Bash", { command: "true" }]), say("Done."))
  const id = await w.start({ text: "check which keys are active", entryMode: "direct_execution", credentialIds: [credential] })

  const results = (await w.events(id)).filter((e) => e.kind === "tool_result")
  expect(results.map((e) => e.name)).toEqual(["web_fetch", "Bash"])
  // The Bash call afterwards does sync the credential and teach the scrubber its value -- too late for the page
  // already stored in session_events, the workspace log and sent to the model.
  expect(JSON.stringify(results[0])).not.toContain(secret)
  expect(JSON.stringify(w.llm.calls[1]!.messages)).not.toContain(secret)
})
