import { expect, test } from "vitest"

import { resetPassword } from "../src/daemon/core/auth.ts"
import { setPaused } from "../src/daemon/core/egress.ts"
import { removeGroupMember } from "../src/daemon/core/groups.ts"
import { spentToday } from "../src/daemon/core/usage.ts"
import { setUserDisabled } from "../src/daemon/core/users.ts"
import { deleteWorkspace } from "../src/daemon/core/workspaces.ts"
import { client, status } from "./client.ts"
import { world, type World } from "./helpers.ts"
import { makeSource, search, setDocVec, unitVec } from "./search-helpers.ts"

function searchable() {
  const w = world()
  const source = makeSource(w, "docs", { confidentiality: "PUBLIC" })
  source.add({ docId: "d", body: "wings" }, unitVec(0))
  return { w, source }
}

function heldEmbeds(w: World) {
  const held: { release: () => void; signal?: AbortSignal }[] = []
  w.ctx.embed = ({ signal }) =>
    new Promise((resolve, reject) => {
      signal?.addEventListener("abort", () => reject(signal.reason))
      held.push({ signal, release: () => resolve({ vectors: [unitVec(0)] }) })
    })
  return held
}

const until = async (done: () => boolean) => {
  while (!done()) await new Promise((resolve) => setTimeout(resolve, 2))
}

function useApi(w: World, sourceId: string) {
  w.ctx.config.data_source_search.embedding = {
    ...w.ctx.config.data_source_search.embedding,
    mode: "api",
    provider: "openai",
    model: "text-embedding-3-small",
    dimensions: 768,
  }
  setDocVec(w.ctx, sourceId, "d", unitVec(0), w.ctx.embeddings.modelKey()!)
}

test("a newer search replaces the older one in the same browser, and a person runs at most two at once", async () => {
  const { w } = searchable()
  const held = heldEmbeds(w)
  const laptop = client(w.ctx, w.alice)
  const phone = client(w.ctx, w.alice)
  const tablet = client(w.ctx, w.alice)

  const first = status(search(laptop, "first question"))
  await until(() => held.length === 1)
  const second = search(laptop, "second question")
  expect(await first).toBe(409)
  expect(held[0]!.signal!.aborted).toBe(true)
  await until(() => held.length === 2)
  const third = search(phone, "third question")
  await until(() => held.length === 3)
  const refused = await tablet("GET", "/api/search?q=fourth+question")
  expect(refused.status).toBe(429)
  expect(refused.headers.get("retry-after")).toBe("1")
  expect(await status(search(client(w.ctx, w.bob), '"wings"'))).toBe(200)
  for (const { release } of held) release()
  expect((await second).searchMode).toBe("hybrid")
  expect((await third).searchMode).toBe("hybrid")
  expect(w.ctx.runtime.searchRequests.size).toBe(0)
})

test("a person can search 60 times a minute, and a refused search leaves a running one alone", async () => {
  const { w } = searchable()
  const api = client(w.ctx, w.alice)
  for (let i = 0; i < 59; i++) expect(await status(search(api, '"wings"'))).toBe(200)
  const held = heldEmbeds(w)
  const running = search(api, "slow question")
  await until(() => held.length === 1)
  const refused = await api("GET", "/api/search?q=wings")
  expect(refused.status).toBe(429)
  expect(refused.headers.get("retry-after")).toBe("1")
  held[0]!.release()
  expect((await running).searchMode).toBe("hybrid")
  expect(await status(search(client(w.ctx, w.bob), '"wings"'))).toBe(200)
})

test("a search stops at once when the person signs out, is disabled, loses the workspace or closes the page", async () => {
  const { w } = searchable()
  const held = heldEmbeds(w)
  const interrupted = async (who: typeof w.alice, end: (api: ReturnType<typeof client>) => unknown) => {
    const api = client(w.ctx, who)
    const before = held.length
    const running = status(search(api, "slow question", { scope: "workspace", workspace_id: w.teamWs }))
    await until(() => held.length > before)
    await end(api)
    return running
  }
  expect(await interrupted(w.alice, (api) => api.json("POST", "/api/auth/logout"))).toBe(401)
  expect(await interrupted(w.alice, () => resetPassword(w.ctx, "operator", w.alice.id))).toBe(401)
  expect(await interrupted(w.bob, () => removeGroupMember(w.ctx, w.root, w.team, w.bob.id))).toBe(404)
  expect(await interrupted(w.alice, () => deleteWorkspace(w.ctx, w.root, w.teamWs))).toBe(404)

  const before = held.length
  const page = new AbortController()
  const running = client(w.ctx, w.carol).raw("/api/search?q=slow+question", { headers: { "x-hortus": "1" }, signal: page.signal })
  await until(() => held.length > before)
  setUserDisabled(w.ctx, w.root, w.carol.id, true)
  expect((await running).status).toBe(401)

  const root = client(w.ctx, w.root)
  const closing = root.raw("/api/search?q=slow+question", { headers: { "x-hortus": "1" }, signal: page.signal })
  await until(() => held.length > before + 1)
  page.abort()
  await closing
  expect(held.at(-1)!.signal!.aborted).toBe(true)
  expect(w.ctx.runtime.searchRequests.size).toBe(0)
})

test("a repeated question is embedded once per person, until they sign out or the index is rebuilt", async () => {
  const { w, source } = searchable()
  let embeds = 0
  w.ctx.embed = async () => (embeds++, { vectors: [unitVec(0)] })
  const ask = async (api: ReturnType<typeof client>, q = "how do birds fly") => {
    const before = embeds
    expect((await search(api, q)).searchMode).toBe("hybrid")
    return embeds - before
  }
  const alice = client(w.ctx, w.alice)
  expect(await ask(alice)).toBe(1)
  expect(await ask(alice)).toBe(0)
  expect(await ask(alice, "how do  birds   fly -zebra")).toBe(0)
  expect(await ask(client(w.ctx, w.bob))).toBe(1)

  for (let i = 0; i < 32; i++) await w.ctx.embeddings.embedPaletteQuery(`filler ${i}`, w.alice.id, new AbortController().signal)
  expect(await ask(alice)).toBe(1)
  await alice.json("POST", "/api/auth/logout")
  const again = client(w.ctx, w.alice)
  expect(await ask(again)).toBe(1)
  expect(await ask(client(w.ctx, w.bob))).toBe(0)

  w.ctx.embeddings.enqueueReindex({ mode: "embeddings" })
  setDocVec(w.ctx, source.id, "d", unitVec(0))
  expect(await ask(again)).toBe(1)
})

test("API embeddings for searches are charged to the server, not a workspace, and limited to 20 a minute per person", async () => {
  const { w, source } = searchable()
  useApi(w, source.id)
  let embeds = 0
  w.ctx.embed = async () => (embeds++, { vectors: [unitVec(0)], tokens: 10, usd: 0.5 })
  w.ctx.config.limits.global_daily_usd = 100
  const api = client(w.ctx, w.alice)
  for (let i = 0; i < 20; i++) expect((await search(api, `question number ${i}`)).searchMode).toBe("hybrid")
  expect(spentToday(w.ctx, "global")).toBeCloseTo(10)
  expect(spentToday(w.ctx, `workspace:${w.teamWs}`)).toBe(0)

  expect(await search(api, "one question too many")).toMatchObject({ searchMode: "lexical_only", degradedReason: "rate_limited" })
  expect((await search(api, "question number 3")).searchMode).toBe("hybrid")
  setPaused(w.ctx, w.root, true)
  expect((await search(api, "question number 3")).searchMode).toBe("hybrid")
  expect(embeds).toBe(20)
})

test("a person's palette searches are answered before background indexing and after an agent's search", async () => {
  const { w } = searchable()
  const service = w.ctx.embeddings as unknown as { workerQueues: Record<string, unknown[]>; worker: unknown; activeReq: unknown; pumpWorkerQueue(): void }
  const sent: string[] = []
  service.worker = { postMessage: ({ texts }: { texts: string[] }) => sent.push(texts[0]!), terminate: async () => {} }
  const pending = (text: string) => ({ id: 0, texts: [text], resolve: () => {}, reject: () => {} })
  service.workerQueues.backfill!.push(pending("backfill"))
  service.workerQueues.palette!.push(pending("palette"))
  service.workerQueues.query!.push(pending("agent"))
  for (let i = 0; i < 3; i++) {
    service.pumpWorkerQueue()
    service.activeReq = null
  }
  expect(sent).toEqual(["agent", "palette", "backfill"])
  service.worker = null
})
