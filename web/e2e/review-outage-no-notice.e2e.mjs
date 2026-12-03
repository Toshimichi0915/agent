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
  "r16-outnote",
  8208,
  async (t) => {
    proxy = await front(8210, t.model.url)
    execFileSync("node", ["src/cli/main.ts", "provider", "set", "anthropic", "--base-url", "http://127.0.0.1:8210"], { cwd: ROOT, env: { ...process.env, HORTUS_HOME: t.HOME }, input: "e2e-key\n" })
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
    assert((await t.api(A, "PATCH", `/api/workspaces/${wid}`, { alwaysEnableSafetyChecks: true })).status === 200, "could not turn on safety checks")
    t.model.push(bash("npm run build"))
    const started = await t.api(A, "POST", `/api/workspaces/${wid}/sessions`, { text: "Build the project", attachmentIds: [], entryMode: "direct_execution", credentialIds: [], mcpServerIds: [] })
    assert(started.status === 200, `could not start a session: ${JSON.stringify(started)}`)
    await A.goto(`${t.BASE}/inbox`)
    for (let i = 0; i < 180; i++) {
      const events = t.db((db) => db.prepare("SELECT payload FROM session_events WHERE kind = 'system_notice'").all())
      if (events.some((e) => e.payload.includes("The safety check could not run"))) break
      await A.waitForTimeout(500)
    }
    const status = t.db((db) => db.prepare("SELECT status FROM sessions").get().status)
    assert(status === "waiting", `control: the session should have stopped and be waiting for the person, but is ${status}`)
    await A.waitForTimeout(1500)
    const inbox = (await A.locator("#main").innerText()).replace(/\s+/g, " ")
    assert(
      !/No notifications yet/.test(inbox),
      `the person started a session, went to the Inbox and waited; the safety check could not run (provider overloaded), so the agent stopped before acting and the session is now waiting for them, but nothing arrives in the Inbox (or any notification channel). The Inbox itself promises "You'll be told here when a turn finishes, a request needs you, or something goes wrong", so they keep waiting for an agent that has already stopped. Inbox: ${inbox}`,
    )
  },
  { model: true, vm: true },
)
proxy?.close()
