import { expect, test } from "vitest"

import type { LlmCall } from "../src/daemon/llm/index.ts"
import type { SessionDetail, SubagentEvent } from "../src/shared/model.ts"
import { engineWorld, say, use } from "./engine-helpers.ts"

const isChild = (call: LlmCall) => !!call.cacheKey?.startsWith("hortus:subagent:")

test("a screenshot a subagent took can be opened from the session like the agent's own", async () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64")
  const child = [use(["browser_screenshot", {}]), say("Took a screenshot.")]
  const parent = [use(["subagent", { tasks: [{ description: "Look at the site", prompt: "Look at the site" }] }]), say("Done.")]
  const w = engineWorld([], { browser: () => ({ text: "Example Domain", url: "https://example.com/", png: png.toString("base64") }) })
  w.llm.script.push(...Array.from({ length: 20 }, () => (call: LlmCall) => (isChild(call) ? child.shift()! : (parent.shift() ?? say("ok")))))
  const id = await w.start({ text: "show me", entryMode: "direct_execution" })
  const [run] = (await w.api.json<SessionDetail>("GET", `/api/sessions/${id}`)).subagentRuns
  const { events } = await w.api.json<{ events: SubagentEvent[] }>("GET", `/api/sessions/${id}/subagents/${run!.id}`)
  const image = (events.find((e) => e.kind === "tool_result")!.payload as { image?: { blobId: string } }).image
  expect(image).toBeDefined()

  const res = await w.api("GET", `/api/sessions/${id}/blobs/${image!.blobId}`)
  expect(res.status).toBe(200)
  expect(Buffer.from(await res.arrayBuffer())).toEqual(png)
})
