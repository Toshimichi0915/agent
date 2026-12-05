import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { duplexPair } from "node:stream"
import { setTimeout as sleep } from "node:timers/promises"
import { expect, test } from "vitest"

import { ExecChannel } from "../src/daemon/vm/channel.ts"
import { serve } from "../src/exec/server.ts"
import { createTools, type Handlers } from "../src/exec/tools.ts"
import { EXEC_PROTOCOL } from "../src/shared/exec.ts"
import { tempDir } from "./review-step2-helpers.ts"

test("hortus-exec decodes a request whose multi-byte UTF-8 character is split across two reads", async () => {
  let listener!: (chunk: Buffer) => void
  let written: string | undefined
  const handlers: Partial<Handlers> = {
    write: ({ content }) => {
      written = content
      return { bytes: Buffer.byteLength(content) }
    },
  }
  serve({ onData: (fn) => (listener = fn), write: () => {} }, handlers, "execution")
  const line = Buffer.from(JSON.stringify({ id: 1, method: "write", params: { path: "a.txt", content: "日本語のテキスト" } }) + "\n")
  const split = line.indexOf(Buffer.from("日")) + 1
  listener(line.subarray(0, split))
  listener(line.subarray(split))
  await sleep(20)
  expect(written).toBe("日本語のテキスト")
})

test("an aborted exec call settles even if the guest never answers", async () => {
  const [host, guest] = duplexPair()
  const channel = new ExecChannel(host)
  channel.cancelGraceMs = 100
  guest.write(JSON.stringify({ event: "ready", kind: "inspect", protocol: EXEC_PROTOCOL }) + "\n")
  await channel.ready
  const outcome = channel.call("git_inspect", { repo: ".", kind: "status" }, AbortSignal.timeout(50)).then(
    () => "resolved",
    () => "rejected",
  )
  expect(await Promise.race([outcome, sleep(1000, "still pending")])).toBe("rejected")
  channel.close()
})

test("a Read result never exceeds the 32 MiB line limit that makes hortusd destroy the VM", async () => {
  const root = tempDir("exec-")
  mkdirSync(join(root, "workspace"))
  mkdirSync(join(root, "uploads"))
  writeFileSync(join(root, "workspace", "lines.txt"), "\n".repeat(4 * 1024 * 1024 - 1))
  const tools = createTools({ workspace: join(root, "workspace"), uploads: join(root, "uploads"), forbidden: [], retryStale: false, env: {} })
  const result = await tools.read({ path: "lines.txt", limit: 1e9 }, new AbortController().signal)
  expect(Buffer.byteLength(JSON.stringify({ id: 1, result }) + "\n")).toBeLessThan(32 * 1024 * 1024)
})
