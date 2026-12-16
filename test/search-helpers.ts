import type { Ctx } from "../src/daemon/context.ts"
import { createDataSource, getDataSource, upsertDocument, type DocumentInput } from "../src/daemon/core/data-sources.ts"
import { vectorToBlob } from "../src/daemon/core/embedding-presets.ts"
import { setResourceEnabled } from "../src/daemon/core/resources.ts"
import type { SearchDocument, SearchResult } from "../src/shared/model.ts"
import type { client } from "./client.ts"
import type { World } from "./helpers.ts"

export const MODEL_KEY = "local:embeddinggemma-300m@768"

export function unitVec(axis: number, extra: Record<number, number> = {}): Float32Array {
  const v = new Float32Array(768)
  v[axis] = 1
  for (const [k, val] of Object.entries(extra)) v[Number(k)] = val
  const norm = Math.hypot(...v)
  return v.map((x) => x / norm)
}

export function makeSource(
  w: World,
  name: string,
  opts: { confidentiality?: "PUBLIC" | "PRIVATE"; integrity?: "CLEAN" | "TAINTED"; enabled?: boolean; readers?: string[] } = {},
) {
  const confidentiality = opts.confidentiality ?? "PRIVATE"
  const acl = opts.readers ? opts.readers.map((id) => ({ kind: "user" as const, id })) : [{ kind: "group" as const, id: w.team }]
  const { id } = createDataSource(w.ctx, w.root, {
    kind: "push",
    name,
    integrationId: null,
    confidentiality,
    integrity: opts.integrity ?? "CLEAN",
    sourceConfig: "{}",
    acl: confidentiality === "PUBLIC" ? [] : acl,
  })
  if (opts.enabled !== false) setResourceEnabled(w.ctx, w.alice, w.teamWs, "data_source", id, true)
  return {
    id,
    ds: () => getDataSource(w.ctx, id)!,
    add: (doc: DocumentInput, vector?: Float32Array) => {
      upsertDocument(w.ctx, getDataSource(w.ctx, id)!, doc)
      if (vector) setDocVec(w.ctx, id, doc.docId, vector)
    },
  }
}

export function setDocVec(ctx: Ctx, dataSourceId: string, docId: string, vector: Float32Array, modelKey = MODEL_KEY): void {
  ctx.db.run(
    `UPDATE data_source_chunks SET embedding = ?, embedding_model = ?
     WHERE doc_rowid = (SELECT id FROM data_source_documents WHERE data_source_id = ? AND doc_id = ?)`,
    vectorToBlob(vector),
    modelKey,
    dataSourceId,
    docId,
  )
}

export const logSourceOf = (ctx: Ctx, workspaceId: string) =>
  ctx.db.get<{ id: string }>("SELECT id FROM data_sources WHERE owner_workspace_id = ?", workspaceId)!.id

type Api = ReturnType<typeof client>
export const search = (api: Api, q: string, params: Record<string, string> = {}) =>
  api.json<SearchResult>("GET", `/api/search?${new URLSearchParams({ q, ...params })}`)
export const preview = (api: Api, dataSourceId: string, docId: string, params: Record<string, string> = {}) =>
  api.json<SearchDocument>("GET", `/api/search/document?${new URLSearchParams({ data_source_id: dataSourceId, doc_id: docId, ...params })}`)
