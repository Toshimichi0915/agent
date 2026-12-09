import { createServer, request } from "node:http"

import { startFakeModel } from "./fake-model.mjs"

export const spawn = (tasks, background = false, text = "") => ({ text, tools: [{ name: "subagent", input: { tasks, background } }] })

export function gate() {
  let open
  const promise = new Promise((done) => (open = done))
  return { promise, open }
}

export async function withSubagentModel(t) {
  const child = await startFakeModel()
  const server = createServer(async (req, res) => {
    let raw = ""
    for await (const chunk of req) raw += chunk
    const system = raw
      ? [JSON.parse(raw).system ?? ""]
          .flat()
          .map((block) => (typeof block === "string" ? block : block.text))
          .join("")
      : ""
    const target = new URL(req.url, system.startsWith("You are a subagent") ? child.url : t.model.url)
    const out = request(target, { method: req.method, headers: { ...req.headers, host: target.host } }, (answer) => {
      res.writeHead(answer.statusCode, answer.headers)
      answer.pipe(res)
    })
    res.on("close", () => out.destroy())
    out.on("error", () => res.destroy())
    out.end(raw)
  })
  await new Promise((done) => server.listen(0, "127.0.0.1", done))
  await t.setProvider(`http://127.0.0.1:${server.address().port}`)
  return child
}
