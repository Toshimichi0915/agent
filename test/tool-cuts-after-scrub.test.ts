import { expect, test } from "vitest"

import { engineWorld, say, use } from "./engine-helpers.ts"
import { envCredential } from "./helpers.ts"

const SECRET = "deploy-TOKEN-secret-value"

test("a browser snapshot shortens labels and values only after secrets are redacted", async () => {
  const label = `${"x".repeat(70)} ${SECRET} and more`
  const page = {
    title: "Settings",
    text: "Your token",
    omittedBytes: 0,
    elements: [{ selector: "#token", kind: "input:text", label, value: `${"y".repeat(70)}${SECRET}` }],
  }
  const w = engineWorld([], { browser: async () => ({ text: "", url: "https://app.example/settings", page }) })
  const credential = envCredential(w.ctx, w.alice, `group:${w.team}`, "deploy")
  w.enable("credential", credential)
  w.llm.script.push(use(["browser_snapshot", {}]), say("Done."))
  const id = await w.start({ text: "look at the settings page", entryMode: "direct_execution", credentialIds: [credential] })

  const output = String((await w.events(id)).find((e) => e.kind === "tool_result")!.output)
  expect(output).toContain("#token — input:text")
  expect(output).not.toContain(SECRET.slice(0, 8))
})

test("a long Grep line is still shown as 500 characters around the match", async () => {
  const text = `${"a".repeat(3000)}needle${"b".repeat(3000)}`
  const w = engineWorld([], { grep: async () => ({ matches: [{ path: "/workspace/a.txt", line: 1, text, at: 3000 }], truncated: false, uploads: [] }) })
  w.llm.script.push(use(["Grep", { pattern: "needle" }]), say("Done."))
  const id = await w.start({ text: "find it", entryMode: "direct_execution" })

  const output = String((await w.events(id)).find((e) => e.kind === "tool_result")!.output)
  expect(output).toBe(`/workspace/a.txt:1: …${"a".repeat(100)}needle${"b".repeat(394)}…`)
})
