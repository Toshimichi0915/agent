import { expect, test } from "vitest"

import { dataSourceSearch } from "../src/daemon/core/broker.ts"
import { createDataSource, getDataSource, upsertDocument } from "../src/daemon/core/data-sources.ts"
import { setResourceEnabled } from "../src/daemon/core/resources.ts"
import { fold } from "../src/daemon/db/index.ts"
import { addSession, world } from "./helpers.ts"
import { fakeLlm } from "./platform.ts"

test("a data_source_search query repeating one short non-ASCII word does not fold every matching body once per repetition", async () => {
  const { ctx, root, alice, team, teamWs } = world()
  const { id } = createDataSource(ctx, root, {
    kind: "push",
    name: "notes",
    integrationId: null,
    confidentiality: "PRIVATE",
    integrity: "CLEAN",
    sourceConfig: "{}",
    acl: [{ kind: "group", id: team }],
  })
  setResourceEnabled(ctx, alice, teamWs, "data_source", id, true)
  const body = `é ${"lorem ipsum dolor sit amet ".repeat(4000)}`
  for (let i = 0; i < 20; i++) upsertDocument(ctx, getDataSource(ctx, id)!, { docId: `d${i}`, body })
  const corpus = 20 * body.length

  let folded = 0
  ctx.db.raw.function("fold", { deterministic: true }, (text: unknown) => {
    if (typeof text !== "string") return text
    folded += text.length
    return fold(text)
  })
  fakeLlm(ctx)
  const session = addSession(ctx, teamWs, { actor: alice, mode: "plan", status: "running" })
  await dataSourceSearch(ctx, session, { q: Array(200).fill("é").join(" "), limit: 5 })

  // 200 repetitions of the same word currently fold the whole corpus 200 times (about 430 MB of text for a 2 MB corpus).
  expect(folded).toBeLessThan(5 * corpus)
})
