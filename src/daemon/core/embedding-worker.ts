import { parentPort, workerData } from "node:worker_threads"
import { AutoModel, AutoTokenizer, env, LogLevel } from "@huggingface/transformers"

import type { LocalEmbeddingPreset } from "../config.ts"
import { EMBEDDING_PRESETS } from "./embedding-presets.ts"

type InitData = {
  preset: LocalEmbeddingPreset
  modelDir: string
}

type WorkerRequest = {
  id: number
  texts: string[]
}

type WorkerResponse = { id: number; ok: true; dims: number; vectors: ArrayBuffer[] } | { id: number; ok: false; error: string }

const { preset: presetId, modelDir } = workerData as InitData
const spec = EMBEDDING_PRESETS[presetId]

env.allowRemoteModels = false
env.allowLocalModels = true
env.logLevel = LogLevel.ERROR

let tokenizer: Awaited<ReturnType<typeof AutoTokenizer.from_pretrained>> | null = null
let model: Awaited<ReturnType<typeof AutoModel.from_pretrained>> | null = null
let loadPromise: Promise<void> | null = null

async function ensureLoaded(): Promise<void> {
  if (model && tokenizer) return
  if (!loadPromise) {
    loadPromise = (async () => {
      tokenizer = await AutoTokenizer.from_pretrained(modelDir, { local_files_only: true })
      model = await AutoModel.from_pretrained(modelDir, {
        dtype: spec.dtype,
        local_files_only: true,
        session_options: { intraOpNumThreads: 2 },
      })
    })().catch((error) => {
      loadPromise = null
      tokenizer = null
      model = null
      throw error
    })
  }
  await loadPromise
}

async function embedTexts(texts: string[]): Promise<{ dims: number; vectors: Float32Array[] }> {
  await ensureLoaded()
  if (!texts.length) return { dims: spec.dims, vectors: [] }
  const inputs = await tokenizer!(texts, { padding: true, truncation: true, max_length: spec.maxLength })
  const out = await model!(inputs)
  const batchLen = texts.length
  const vectors: Float32Array[] = new Array(batchLen)

  if (spec.pooling === "sentence_embedding" && out.sentence_embedding) {
    const tensor = out.sentence_embedding
    const dims = tensor.dims[1] as number
    const data = tensor.data as Float32Array
    for (let b = 0; b < batchLen; b++) {
      const vec = new Float32Array(dims)
      vec.set(data.subarray(b * dims, (b + 1) * dims))
      vectors[b] = vec
    }
    return { dims, vectors }
  }

  const hidden = out.last_hidden_state ?? out.token_embeddings
  if (!hidden) throw new Error(`Embedding model returned unexpected output keys: ${Object.keys(out).join(", ")}`)
  const seqLen = hidden.dims[1] as number
  const dims = hidden.dims[2] as number
  const data = hidden.data as Float32Array
  const maskData = inputs.attention_mask?.data
  for (let b = 0; b < batchLen; b++) {
    const vec = new Float32Array(dims)
    let count = 0
    for (let t = 0; t < seqLen; t++) {
      const m = maskData ? Number(maskData[b * seqLen + t]) : 1
      if (m === 0) continue
      count += m
      const base = (b * seqLen + t) * dims
      for (let d = 0; d < dims; d++) vec[d] = vec[d]! + data[base + d]! * m
    }
    if (count > 0) {
      const inv = 1 / count
      for (let d = 0; d < dims; d++) vec[d] = vec[d]! * inv
    }
    vectors[b] = vec
  }
  return { dims, vectors }
}

let queue: Promise<void> = Promise.resolve()

parentPort!.on("message", (msg: WorkerRequest) => {
  const handle = async () => {
    try {
      const { dims, vectors } = await embedTexts(msg.texts)
      const buffers = vectors.map((v) => v.buffer as ArrayBuffer)
      const response: WorkerResponse = { id: msg.id, ok: true, dims, vectors: buffers }
      parentPort!.postMessage(response, buffers)
    } catch (error) {
      const response: WorkerResponse = { id: msg.id, ok: false, error: error instanceof Error ? error.message : String(error) }
      parentPort!.postMessage(response)
    }
  }
  queue = queue.then(handle, handle)
})
