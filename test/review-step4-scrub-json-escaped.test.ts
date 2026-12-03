import { expect, test } from "vitest"
import { createCredential } from "../src/daemon/core/resources.ts"
import { engineWorld, say, use } from "./engine-helpers.ts"

test("a secret containing a quote or backslash is redacted when a tool prints it inside JSON", async () => {
  const secret = String.raw`Zq8"pW\x3!kLm`
  const printed = JSON.stringify({ DB_PASSWORD: secret })
  const w = engineWorld([], { bash: () => ({ exitCode: 0, signal: null, timedOut: false, output: printed, omittedBytes: 0 }) })
  const credential = createCredential(w.ctx, w.alice, {
    scope: `group:${w.team}`,
    kind: "env",
    name: "db",
    description: "",
    confidentiality: "PRIVATE",
    acl: [],
    targetDomains: [],
    env: [{ key: "DB_PASSWORD", value: secret, secret: true }],
  })
  w.enable("credential", credential)
  w.llm.script.push(use(["Bash", { command: "python3 -c 'import json,os; print(json.dumps({\"DB_PASSWORD\": os.environ[\"DB_PASSWORD\"]}))'" }]), say("done"))
  const id = await w.start({ text: "show the db config", entryMode: "direct_execution", credentialIds: [credential] })

  const result = (await w.events(id)).find((event) => event.kind === "tool_result") as { output: string }
  // The value reaches the model and the Console only trivially escaped: Zq8\"pW\\x3!kLm
  expect(result.output).not.toContain(JSON.stringify(secret).slice(1, -1))
  const sent = JSON.stringify(w.llm.calls.at(-1)!.messages)
  expect(sent).not.toContain(JSON.stringify(JSON.stringify(secret).slice(1, -1)).slice(1, -1))
})
