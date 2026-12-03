import { createServer, request } from "node:http"
import { execFileSync } from "node:child_process"
import { run, assert, ADMIN_PW, ROOT } from "./lib.mjs"
import { bash } from "./fake-model.mjs"

function front(port, target) {
  const server = createServer(async (req, res) => {
    let raw = ""
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    const system = [body.system ?? ""].flat().map((b) => (typeof b === "string" ? b : b.text)).join("")
    if (system.startsWith("You are the safety classifier")) {
      res.writeHead(529, { "Content-Type": "application/json", "x-should-retry": "false" })
      return res.end(JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }))
    }
    const up = request(`${target}${req.url}`, { method: req.method, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode, r.headers)
      r.pipe(res)
    })
    up.end(raw)
  })
  return new Promise((done) => server.listen(port, "127.0.0.1", () => done(server)))
}

let proxy
await run(
  "r15-outage",
  8160,
  async (t) => {
    proxy = await front(8162, t.model.url)
    execFileSync("node", ["src/cli/main.ts", "provider", "set", "anthropic", "--base-url", "http://127.0.0.1:8162"], { cwd: ROOT, env: { ...process.env, HORTUS_HOME: t.HOME }, input: "e2e-key\n" })
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
    assert((await t.api(A, "PATCH", `/api/workspaces/${wid}`, { alwaysEnableSafetyChecks: true })).status === 200, "could not turn on safety checks")
    t.model.push(bash("ls"), bash("ls"), bash("ls"), bash("ls"))
    await A.goto(`${t.BASE}/w/${wid}/new`)
    await A.getByRole("button", { name: /How to start/ }).click()
    await A.getByRole("menuitemradio", { name: /Start working/ }).click()
    await A.getByLabel("Message to hortus").fill("List the project files")
    await A.getByLabel("Message to hortus").press("Enter")
    await A.waitForURL(/\/s\//)
    const conversation = A.locator("#conversation")
    const notice = conversation.getByText("The safety check could not run", { exact: false })
    await notice.waitFor({ timeout: 90000 })
    const text = (await notice.innerText()).trim()
    assert(/overloaded or unavailable/.test(text) && !/[{}]/.test(text), `the notice does not explain the outage in plain words: ${text}`)
    assert((await A.getByRole("heading", { name: "Paused by a safety check" }).count()) === 0, "an outage of the safety check is presented as a safety block with an override card")
    assert((await conversation.getByText("Blocked by safety check").count()) === 0, "a call that was never judged is labelled as blocked by the safety check")
    await conversation.getByText("Not run").first().waitFor()
    await A.getByLabel("Message to hortus").fill("try again")
  },
  { model: true, vm: true },
)
proxy?.close()
