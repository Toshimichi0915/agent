import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, expect, test } from "vitest"

import { createTools } from "../src/exec/tools.ts"
import { PAGE_BYTES } from "../src/shared/exec.ts"
import { engineWorld, say, use } from "./engine-helpers.ts"
import { envCredential } from "./helpers.ts"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

test("Read on a single line longer than 20 KB scrubs secrets before truncating so no partial secret leaks", async () => {
  mkdirSync(join(process.cwd(), ".tmp"), { recursive: true })
  const root = mkdtempSync(join(process.cwd(), ".tmp", "read-secret-"))
  roots.push(root)
  for (const dir of ["workspace", "uploads"]) mkdirSync(join(root, dir))
  const guestTools = createTools({ workspace: join(root, "workspace"), uploads: join(root, "uploads"), forbidden: [], retryStale: false, env: {} })

  const w = engineWorld([], { read: (params) => guestTools.read(params, new AbortController().signal) })
  const credential = envCredential(w.ctx, w.alice, `group:${w.team}`, "deploy")
  const secret = "deploy-TOKEN-secret-value"
  w.enable("credential", credential)

  const cutAt = PAGE_BYTES - 7 - 64
  writeFileSync(join(root, "workspace", "bundle.min.js"), `${"a".repeat(cutAt - 12)}${secret}${"b".repeat(5000)}\n`)

  w.llm.script.push(use(["Read", { path: "bundle.min.js" }]), say("Done."))
  const id = await w.start({ text: "inspect bundle.min.js", entryMode: "direct_execution", credentialIds: [credential] })

  const output = String((await w.events(id)).find((e) => e.kind === "tool_result")!.output)
  expect(output).not.toContain(secret.slice(0, 12))
  expect(JSON.stringify(w.llm.calls[1]!.messages)).not.toContain(secret.slice(0, 12))
})
