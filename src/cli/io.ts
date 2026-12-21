import { request } from "node:http"
import { createInterface } from "node:readline/promises"
import { Writable } from "node:stream"
import { text } from "node:stream/consumers"

import { resolvePaths } from "../daemon/paths.ts"

export function call<T>(path: string, payload: unknown): Promise<T> {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: resolvePaths().cliSock, path, method: "POST", headers: { "content-type": "application/json" } }, (res) => {
      let text = ""
      res.on("data", (chunk) => (text += chunk))
      res.on("end", () => {
        const data = JSON.parse(text || "{}") as T & { error?: string }
        if (res.statusCode === 200) resolve(data)
        else reject(new Error(data.error ?? `hortusd answered ${res.statusCode}`))
      })
    })
    req.on("error", (e: NodeJS.ErrnoException) =>
      reject(e.code === "ENOENT" || e.code === "ECONNREFUSED" ? new Error("hortusd is not running. Start it with `hortusd` first.") : e),
    )
    req.end(JSON.stringify(payload))
  })
}

let piped: Promise<string[]> | undefined

export async function ask(question: string, hidden = false): Promise<string> {
  if (!process.stdin.isTTY) {
    piped ??= text(process.stdin).then((input) => input.replace(/\n$/, "").split("\n"))
    const answer = (await piped).shift()
    if (answer === undefined) throw new Error(`No answer was given for "${question.trim()}"`)
    return answer.replace(/\r$/, "")
  }
  let muted = false
  const output = new Writable({
    write(chunk, _encoding, done) {
      if (!muted) process.stdout.write(chunk)
      done()
    },
  })
  const rl = createInterface({ input: process.stdin, output, terminal: true })
  let isOnNewLine = false
  try {
    const answer = rl.question(question)
    muted = hidden
    const given = await answer
    isOnNewLine = !hidden
    return given
  } finally {
    rl.close()
    if (!isOnNewLine) process.stdout.write("\n")
  }
}
