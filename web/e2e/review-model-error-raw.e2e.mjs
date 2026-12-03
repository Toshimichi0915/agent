import { createServer } from "node:http"
import { execFileSync } from "node:child_process"
import { run, assert, ADMIN_PW, ROOT } from "./lib.mjs"

function overloadedModel(port) {
  const server = createServer(async (req, res) => {
    for await (const chunk of req) void chunk
    res.writeHead(529, { "Content-Type": "application/json", "x-should-retry": "false" })
    res.end(JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }))
  })
  return new Promise((done) => server.listen(port, "127.0.0.1", () => done(server)))
}

const model = await overloadedModel(8101)
await run(
  "r14-modelerr",
  8100,
  async (t) => {
    execFileSync("node", ["src/cli/main.ts", "provider", "set", "anthropic", "--base-url", "http://127.0.0.1:8101"], { cwd: ROOT, env: { ...process.env, HORTUS_HOME: t.HOME }, input: "e2e-key\n" })
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
    await A.goto(`${t.BASE}/w/${wid}/new`)
    await A.getByLabel("Message to hortus").fill("Summarize the README")
    await A.getByLabel("Message to hortus").press("Enter")
    await A.waitForURL(/\/s\//)
    const conversation = A.locator("#conversation")
    const notice = conversation.getByText("The model request failed", { exact: false })
    await notice.waitFor({ timeout: 90000 })
    const text = (await notice.innerText()).trim()
    assert(
      !/[{}]|overloaded_error|"type"/.test(text),
      `when the model provider is overloaded (HTTP 529, which happens in normal use), the transcript shows the provider's raw JSON error and says nothing about what to do:\n  ${text}`,
    )
  },
  { vm: true },
)
model.close()
