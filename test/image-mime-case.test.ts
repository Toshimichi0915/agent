import { expect, test } from "vitest"

import { dataSourceReadAttachment } from "../src/daemon/core/broker.ts"
import { attachmentsOf, createDataSource, getDataSource, upsertDocument } from "../src/daemon/core/data-sources.ts"
import { setResourceEnabled } from "../src/daemon/core/resources.ts"
import { addSession, world } from "./helpers.ts"
import { fakeLlm } from "./platform.ts"

test("an image attachment pushed with an upper-case MIME type is handed over as an image, like a lower-case one", async () => {
  const { ctx, root, alice, team, teamWs } = world()
  const { id } = createDataSource(ctx, root, {
    kind: "push",
    name: "vendor",
    integrationId: null,
    confidentiality: "PRIVATE",
    integrity: "CLEAN",
    sourceConfig: "{}",
    acl: [{ kind: "group", id: team }],
  })
  const png = Buffer.from("89504e470d0a1a0a", "hex")
  upsertDocument(ctx, getDataSource(ctx, id)!, { docId: "d1", body: "report", attachments: [{ filename: "chart.png", mimeType: "IMAGE/PNG", data: png }] })
  setResourceEnabled(ctx, alice, teamWs, "data_source", id, true)
  const session = addSession(ctx, teamWs, { actor: alice, mode: "plan", status: "running" })
  fakeLlm(ctx)

  const [attachment] = attachmentsOf(ctx, id, "d1")
  const result = await dataSourceReadAttachment(ctx, session, { dataSourceId: id, docId: "d1", attachmentId: attachment!.id })

  expect(result.image).toBeDefined()
})
