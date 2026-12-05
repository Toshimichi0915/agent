import { createServer } from "node:http"

const PLAN = (actions) =>
  `## Summary\nDo what was asked.\n\n## Actions\n${actions}\n\n## Declassified Facts\nNone.\n\n## Requested Credentials & MCP Servers\nNone.\n`

export const plan = (actions = "1. Run the agreed command.", extra = {}) => ({
  tools: [{ name: "submit_plan", input: { markdown: PLAN(actions), credentials: [], mcp_servers: [], ...extra } }],
})
export const bash = (command, text = "") => ({ text, tools: [{ name: "Bash", input: { command } }] })
export const say = (text) => ({ text })

const sse = (res, event) => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
const lastText = (body) =>
  [body.messages.at(-1)?.content ?? []]
    .flat()
    .map((block) => (typeof block === "string" ? block : (block.text ?? "")))
    .join("\n")

export async function startFakeModel() {
  const queue = []
  const requests = []
  const state = { deny: null, denyReason: "This command is not part of what was asked.", warnings: [], pi: "CLEAN", title: "" }
  let calls = 0

  const answer = (system, body) => {
    if (system.startsWith("You are the safety classifier")) {
      const denied = !!state.deny && state.deny.test(lastText(body).split("<candidate>").at(-1))
      if (body.max_tokens === 8) return { role: "classifier", text: denied ? "yes" : "no" }
      return { role: "classifier", text: denied ? `DENY\n${state.denyReason}` : "ALLOW\nWithin what was asked." }
    }
    if (system.startsWith("You review a document")) return { role: "prescan", text: JSON.stringify({ warnings: state.warnings }) }
    if (system.startsWith("You are a prompt-injection detector")) return { role: "pi", text: state.pi }
    if (system.startsWith("You name conversations")) return { role: "title", text: state.title }
    if (lastText(body).includes("Your context is being compacted."))
      return { role: "compaction", text: "Summary: the earlier conversation was about running a few test commands." }
    return { role: "agent", ...(queue.shift() ?? say("Done.")) }
  }

  const server = createServer(async (req, res) => {
    if (req.method === "GET" && req.url?.startsWith("/v1/models")) {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ data: [] }))
      return
    }
    let raw = ""
    for await (const chunk of req) raw += chunk
    const body = JSON.parse(raw)
    const system = [body.system ?? ""]
      .flat()
      .map((block) => (typeof block === "string" ? block : block.text))
      .join("")
    const reply = answer(system, body)
    requests.push({ role: reply.role, system, body })
    let open = true
    res.on("close", () => (open = false))
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" })
    const id = `msg_${++calls}`
    sse(res, {
      type: "message_start",
      message: {
        id,
        type: "message",
        role: "assistant",
        model: body.model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: reply.inputTokens ?? 100, output_tokens: 0 },
      },
    })
    await reply.until
    for (let waited = 0; open && waited < (reply.delayMs ?? 0); waited += 50) await sleep(50)
    if (!open) return
    let index = 0
    if (reply.text) {
      sse(res, { type: "content_block_start", index, content_block: { type: "text", text: "" } })
      sse(res, { type: "content_block_delta", index, delta: { type: "text_delta", text: reply.text } })
      sse(res, { type: "content_block_stop", index: index++ })
    }
    for (const [n, tool] of (reply.tools ?? []).entries()) {
      sse(res, { type: "content_block_start", index, content_block: { type: "tool_use", id: `toolu_${calls}_${n}`, name: tool.name, input: {} } })
      sse(res, { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify(tool.input) } })
      sse(res, { type: "content_block_stop", index: index++ })
    }
    sse(res, {
      type: "message_delta",
      delta: { stop_reason: reply.tools?.length ? "tool_use" : "end_turn", stop_sequence: null },
      usage: { output_tokens: 20 },
    })
    sse(res, { type: "message_stop" })
    res.end()
  })
  await new Promise((done) => server.listen(0, "127.0.0.1", done))
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    state,
    push: (...replies) => void queue.push(...replies),
    pending: () => queue.length,
    close: () => {
      server.closeAllConnections()
      server.close()
    },
  }
}
