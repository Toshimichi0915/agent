import { expect, test } from "vitest"

import { engineWorld, say, use } from "./engine-helpers.ts"

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=="

test("only the most recent screenshots stay visible to the model, and older ones are retired in batches", async () => {
  const shots = Array.from({ length: 21 }, () => use(["browser_screenshot", {}]))
  const w = engineWorld([...shots, say("Done.")], { browser: () => ({ text: "page", url: "https://example.com/", png: PNG }) })
  w.ctx.db.run("UPDATE workspaces SET default_max_turns = 100 WHERE id = ?", w.teamWs)
  await w.start({ text: "take many screenshots", entryMode: "direct_execution" })

  const count = (index: number, needle: string) => JSON.stringify(w.llm.calls[index]!.messages).split(needle).length - 1
  expect(count(20, '"type":"image"')).toBe(20)
  expect(count(21, '"type":"image"')).toBe(11)
  expect(count(21, "An earlier image is no longer shown")).toBe(10)
})

test("a screenshot the guest sends that is not a real image is stored as a note, never as an image", async () => {
  const w = engineWorld([use(["browser_screenshot", {}]), say("Hm.")], {
    browser: () => ({ text: "page", url: "https://example.com/", png: Buffer.from("not an image").toString("base64") }),
  })
  const id = await w.start({ text: "show me", entryMode: "direct_execution" })
  const result = (await w.events(id)).find((e) => e.kind === "tool_result")!
  expect(result.image).toBeUndefined()
  expect(result.output).toContain("The image can't be shown")
  expect(JSON.stringify(w.llm.calls[1]!.messages)).not.toContain('"type":"image"')
})
