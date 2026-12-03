import { createServer } from "node:http"
import { execFileSync } from "node:child_process"
import { run, assert, ADMIN_PW, ROOT } from "./lib.mjs"
import { seedSchedule } from "./seed.mjs"

function refusingModel(port) {
  const server = createServer(async (req, res) => {
    for await (const chunk of req) void chunk
    res.writeHead(401, { "Content-Type": "application/json" })
    res.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }))
  })
  return new Promise((done) => server.listen(port, "127.0.0.1", () => done(server)))
}

const model = await refusingModel(8167)
await run(
  "r15-schederr",
  8166,
  async (t) => {
    execFileSync("node", ["src/cli/main.ts", "provider", "set", "anthropic", "--base-url", "http://127.0.0.1:8167"], { cwd: ROOT, env: { ...process.env, HORTUS_HOME: t.HOME }, input: "e2e-key\n" })
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
    t.db((db) => seedSchedule(db, { id: "sc_night", workspaceId: wid, userId: me.id, name: "Nightly digest", next_fire_at: new Date(Date.now() - 1000).toISOString() }))
    await A.goto(`${t.BASE}/w/${wid}/schedules`)
    const card = A.locator("#main li", { has: A.getByRole("heading", { name: /Nightly digest/ }) })
    await card.getByText("Failed", { exact: true }).waitFor({ timeout: 120000 })
    await card.getByRole("link", { name: /Last run/ }).click()
    await A.waitForURL(/\/s\//)
    await A.getByRole("button", { name: "Follow up" }).waitFor()
    const text = await A.locator("#main").innerText()
    assert(
      /API key|System Admin/i.test(text),
      `a scheduled run whose model request is refused because hortus's API key is wrong (the same failure an interactive session explains as "the AI provider refused hortus's API key. Ask a System Admin to check it.") says only "${/This scheduled run[^\n]*/.exec(text)?.[0]}": no reason and no next step, on the run page or the schedule card, so every later run fails the same way without anyone learning why. Run page:\n${text}`,
    )
  },
  { vm: true },
)
model.close()
