import { createServer, request } from "node:http"
import { execFileSync } from "node:child_process"
import { run, assert, ADMIN_PW, ROOT } from "./lib.mjs"
import { seedSession } from "./seed.mjs"

await run(
  "u5-compact",
  7634,
  async (t) => {
    const target = new URL(t.model.url)
    let delayed = 0
    const slow = createServer(async (req, res) => {
      let raw = ""
      for await (const chunk of req) raw += chunk
      if (raw.includes("Your context is being compacted.") && ++delayed) await new Promise((done) => setTimeout(done, 8000))
      const out = request({ host: target.hostname, port: target.port, path: req.url, method: req.method, headers: req.headers }, (answer) => {
        res.writeHead(answer.statusCode, answer.headers)
        answer.pipe(res)
      })
      out.end(raw)
    })
    await new Promise((done) => slow.listen(7637, "127.0.0.1", done))
    try {
      execFileSync("node", ["src/cli/main.ts", "provider", "set", "anthropic", "--base-url", "http://127.0.0.1:7637"], { cwd: ROOT, env: { ...process.env, HORTUS_HOME: t.HOME }, input: "e2e-key\n" })
      const A = await t.page()
      await t.login(A, "admin", ADMIN_PW)
      const me = (await t.api(A, "GET", "/api/snapshot")).body.me
      const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
      const events = []
      for (let i = 1; i <= 6; i++) events.push(["plan", "user_msg", { text: `Question ${i}`, userId: me.id, attachmentIds: [] }], ["plan", "assistant_msg", { text: `Answer ${i}` }])
      t.db((db) => seedSession(db, { id: "s_long", workspaceId: wid, userId: me.id, title: "Long chat", events }))

      await A.goto(`${t.BASE}/w/${wid}/s/s_long`)
      await A.getByText("Answer 6", { exact: true }).waitFor()
      await A.getByRole("button", { name: "Session actions" }).click()
      await A.getByRole("menuitem", { name: "Summarize earlier conversation" }).click()
      await A.waitForTimeout(2000)
      const main = A.locator("#main")
      const shown = {
        progress: await main.getByText(/summariz/i).count(),
        status: await main.getByText("Waiting for you", { exact: true }).count(),
        composerOpen: await A.getByLabel("Message to hortus").isEnabled(),
      }
      await A.getByText("Earlier conversation summarized", { exact: true }).waitFor({ timeout: 30000 })
      assert(delayed > 0, "the summary request did not go through the slow model, so this check proves nothing")
      assert(
        shown.progress > 0 || !shown.status || !shown.composerOpen,
        `2 s after choosing "Summarize earlier conversation" (a model request that takes as long as the model needs) nothing on the page shows that it is running: the status still says "Waiting for you", the composer still accepts a reply, and no progress text is shown (${JSON.stringify(shown)}). The result only appears as a toast when it is done; a message sent meanwhile makes the summary fail`,
      )
    } finally {
      slow.close()
    }
  },
  { model: true },
)
