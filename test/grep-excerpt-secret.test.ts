import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, expect, test } from "vitest"

import { createTools } from "../src/exec/tools.ts"
import { engineWorld, say, use } from "./engine-helpers.ts"
import { envCredential } from "./helpers.ts"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

test("a Grep match on a long line (e.g. a minified bundle with an inlined token) never shows part of an approved secret", async () => {
  mkdirSync(join(process.cwd(), ".tmp"), { recursive: true })
  const root = mkdtempSync(join(process.cwd(), ".tmp", "grep-excerpt-"))
  roots.push(root)
  for (const dir of ["workspace", "uploads"]) mkdirSync(join(root, dir))
  const guestTools = createTools({ workspace: join(root, "workspace"), uploads: join(root, "uploads"), forbidden: [], retryStale: false, env: {} })

  const w = engineWorld([], { grep: (params, signal) => guestTools.grep(params, signal ?? new AbortController().signal) })
  const credential = envCredential(w.ctx, w.alice, `group:${w.team}`, "deploy")
  const secret = "deploy-TOKEN-secret-value"
  w.enable("credential", credential)

  // `npm run build` with the credential in the environment inlined it into a one-line bundle.
  writeFileSync(
    join(root, "workspace", "bundle.min.js"),
    `${"a".repeat(1000)}apiUrl:"https://api.example.com",${"b".repeat(340)}apiKey:"${secret}",${"c".repeat(1000)}\n`,
  )

  w.llm.script.push(use(["Grep", { pattern: "apiUrl" }]), say("Found it."))
  const id = await w.start({ text: "where is the API configured?", entryMode: "direct_execution", credentialIds: [credential] })

  const output = String((await w.events(id)).find((e) => e.kind === "tool_result")!.output)
  expect(output).toContain("apiUrl")
  // The guest cuts the line to 500 characters before the host scrubs it, so the redaction no longer
  // recognises the secret and its first 19 characters are stored, shown in the Console and sent to the model.
  expect(output).not.toContain(secret.slice(0, 12))
  expect(JSON.stringify(w.llm.calls[1]!.messages)).not.toContain(secret.slice(0, 12))
})
