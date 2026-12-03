import { createServer } from "node:http"
import { execFileSync } from "node:child_process"
import { run, assert, ADMIN_PW, ROOT } from "./lib.mjs"

const replies = [
  { text: "Here is the first half of a very long answer", stop: "max_tokens" },
  { text: "and here is the rest of it.", stop: "end_turn" },
]

function fakeModel(port) {
  const sse = (res, event) => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
  const server = createServer(async (req, res) => {
    let raw = ""
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    const system = [body.system ?? ""].flat().map((b) => (typeof b === "string" ? b : b.text)).join("")
    const agent = !/^You (are the safety classifier|review a document|are a prompt-injection detector)/.test(system)
    const reply = agent ? (replies.shift() ?? { text: "Done.", stop: "end_turn" }) : { text: system.startsWith("You review") ? '{"warnings":[]}' : system.startsWith("You are a prompt") ? "CLEAN" : "no", stop: "end_turn" }
    res.writeHead(200, { "Content-Type": "text/event-stream" })
    sse(res, { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 0 } } })
    sse(res, { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })
    sse(res, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: reply.text } })
    sse(res, { type: "content_block_stop", index: 0 })
    sse(res, { type: "message_delta", delta: { stop_reason: reply.stop, stop_sequence: null }, usage: { output_tokens: 20 } })
    sse(res, { type: "message_stop" })
    res.end()
  })
  return new Promise((done) => server.listen(port, "127.0.0.1", () => done(server)))
}

await fakeModel(8061)
await run(
  "r13-cut",
  8060,
  async (t) => {
    execFileSync("node", ["src/cli/main.ts", "provider", "set", "anthropic", "--base-url", "http://127.0.0.1:8061"], { cwd: ROOT, env: { ...process.env, HORTUS_HOME: t.HOME }, input: "e2e-key\n" })
    const A = await t.page()
    await t.login(A, "admin", ADMIN_PW)
    const me = (await t.api(A, "GET", "/api/snapshot")).body.me
    const wid = (await t.api(A, "POST", "/api/workspaces", { name: "ws", ownerKind: "user", ownerId: me.id })).body.id
    await A.goto(`${t.BASE}/w/${wid}/new`)
    await A.getByLabel("Message to hortus").fill("Explain the build in detail")
    await A.getByLabel("Message to hortus").press("Enter")
    await A.waitForURL(/\/s\//)
    const conversation = A.locator("#conversation")
    await conversation.getByText("and here is the rest of it.").waitFor({ timeout: 90000 })
    const text = await conversation.innerText()
    assert(
      !/Your reply was cut off|Continue from where you stopped/.test(text),
      `when the model hits its output limit, the person reading the transcript is shown the instruction meant for the model ("Your reply was cut off because it reached the output limit. Continue from where you stopped, in smaller steps."), as if they had replied and should continue. Transcript:\n${text}`,
    )
  },
  { vm: true },
)
