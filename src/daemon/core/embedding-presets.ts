import { existsSync, statSync } from "node:fs"
import { join } from "node:path"

import type { DataSourceEmbeddingConfig, LocalEmbeddingPreset } from "../config.ts"
import { sha256hex } from "../crypto.ts"

export type PresetFile = {
  path: string
  bytes: number
  sha256: string
}

export type LocalPresetSpec = {
  id: LocalEmbeddingPreset
  repo: string
  revision: string
  dtype: "q4" | "q8"
  dims: number
  maxLength: number
  batchSize: number
  pooling: "sentence_embedding" | "mean"
  minCosine: number
  relativeDrop: number
  totalBytes: number
  files: readonly PresetFile[]
  formatQuery(query: string): string
  formatPassage(title: string, text: string): string
}

export const EMBEDDING_PRESETS: Record<LocalEmbeddingPreset, LocalPresetSpec> = {
  "embeddinggemma-300m": {
    id: "embeddinggemma-300m",
    repo: "onnx-community/embeddinggemma-300m-ONNX",
    revision: "5090578d9565bb06545b4552f76e6bc2c93e4a66",
    dtype: "q4",
    dims: 768,
    maxLength: 512,
    batchSize: 4,
    pooling: "sentence_embedding",
    minCosine: 0.35,
    relativeDrop: 0.08,
    totalBytes: 218_726_989,
    files: [
      { path: "config.json", bytes: 1765, sha256: "6e1f06404b7163e0325ed2ea3e6781cde50f4a50b31780a95ad0d30e8404d77b" },
      { path: "tokenizer.json", bytes: 20_323_312, sha256: "4dda02faaf32bc91031dc8c88457ac272b00c1016cc679757d1c441b248b9c47" },
      { path: "tokenizer_config.json", bytes: 1_156_830, sha256: "3ca953eea6c3c9fcda9cf3df22949ff18b216f7c74bd6459230f3f1013953f3a" },
      { path: "onnx/model_q4.onnx", bytes: 519_322, sha256: "ad1dfee81a70f7944b9b9d1cc6e48075b832881cf33fab2f2b248be78f3f0043" },
      { path: "onnx/model_q4.onnx_data", bytes: 196_725_760, sha256: "599962c3143b040de2dd05e5975be3e9091dd067cacc6a8f7186e3203bab9e02" },
    ],
    formatQuery: (q) => `task: search result | query: ${q}`,
    formatPassage: (title, text) => `title: ${title.trim() || "none"} | text: ${text}`,
  },
  "multilingual-e5-small": {
    id: "multilingual-e5-small",
    repo: "Xenova/multilingual-e5-small",
    revision: "761b726dd34fb83930e26aab4e9ac3899aa1fa78",
    dtype: "q8",
    dims: 384,
    maxLength: 512,
    batchSize: 8,
    pooling: "mean",
    minCosine: 0.82,
    relativeDrop: 0.06,
    totalBytes: 135_392_016,
    files: [
      { path: "config.json", bytes: 658, sha256: "cb99455288675345e1a4f411438d5d0adbba5fbd3a67ea4fb03c015433b996c1" },
      { path: "tokenizer.json", bytes: 17_082_730, sha256: "0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39" },
      { path: "tokenizer_config.json", bytes: 443, sha256: "a1d6bc8734a6f635dc158508bef000f8e2e5a759c7d92f984b2c86e5ff53425b" },
      { path: "onnx/model_quantized.onnx", bytes: 118_308_185, sha256: "f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193" },
    ],
    formatQuery: (q) => `query: ${q}`,
    formatPassage: (title, text) => `passage: ${title.trim() ? `${title.trim()}\n${text}` : text}`,
  },
}

export function presetFor(cfg: DataSourceEmbeddingConfig): LocalPresetSpec | null {
  if (cfg.mode !== "local" || !cfg.model) return null
  return EMBEDDING_PRESETS[cfg.model as LocalEmbeddingPreset] ?? null
}

export function presetCacheDir(modelsRoot: string, preset: LocalPresetSpec): string {
  return join(modelsRoot, preset.repo)
}

export function isPresetCached(modelsRoot: string, preset: LocalPresetSpec): boolean {
  const dir = presetCacheDir(modelsRoot, preset)
  return preset.files.every((file) => {
    const full = join(dir, file.path)
    if (!existsSync(full)) return false
    try {
      return statSync(full).size === file.bytes
    } catch {
      return false
    }
  })
}

export function canonicalEmbeddingModelKey(cfg: DataSourceEmbeddingConfig): string | null {
  if (cfg.mode === "off") return null
  if (cfg.mode === "local") {
    const preset = presetFor(cfg)
    if (!preset) return null
    return `local:${preset.id}@${preset.dims}`
  }
  const providerPart = cfg.provider ?? "custom"
  const endpointPart = cfg.endpoint ? `:${sha256hex(cfg.endpoint).slice(0, 8)}` : ""
  return `api:${providerPart}${endpointPart}:${cfg.model}@${cfg.dimensions ?? "default"}`
}

export function expectedEmbeddingDim(cfg: DataSourceEmbeddingConfig): number | null {
  if (cfg.mode === "local") return presetFor(cfg)?.dims ?? null
  if (cfg.mode === "api") return cfg.dimensions
  return null
}

export function effectiveSemanticCutoffs(cfg: DataSourceEmbeddingConfig): { minCosine: number; relativeDrop: number } {
  if (cfg.mode === "local") {
    const preset = presetFor(cfg)
    return {
      minCosine: cfg.min_cosine ?? preset?.minCosine ?? 0.35,
      relativeDrop: preset?.relativeDrop ?? 0.08,
    }
  }
  return {
    minCosine: cfg.min_cosine ?? 0.38,
    relativeDrop: 0.08,
  }
}

export function validateAndNormalizeVector(values: ArrayLike<number>, expectedDim: number | null): Float32Array {
  const len = values.length
  if (expectedDim !== null) {
    if (len !== expectedDim) throw new Error(`Embedding vector had ${len} dimensions, expected ${expectedDim}.`)
  } else if (len < 4 || len > 4096) {
    throw new Error(`Embedding vector dimension ${len} is outside the allowed 4..4096 range.`)
  }
  const out = new Float32Array(len)
  let normSq = 0
  for (let i = 0; i < len; i++) {
    const v = values[i]
    if (typeof v !== "number" || !Number.isFinite(v)) throw new Error("Embedding vector contained non-finite values.")
    out[i] = v
    normSq += v * v
  }
  const norm = Math.sqrt(normSq)
  if (!Number.isFinite(norm) || norm <= 1e-12) throw new Error("Embedding vector had zero norm.")
  const inv = 1 / norm
  for (let i = 0; i < len; i++) out[i] = out[i]! * inv
  return out
}

export function vectorToBlob(vec: Float32Array): Buffer {
  const buf = Buffer.allocUnsafe(vec.length * 4)
  for (let i = 0; i < vec.length; i++) buf.writeFloatLE(vec[i]!, i * 4)
  return buf
}

export function blobToVector(buf: Buffer): Float32Array {
  const len = buf.byteLength >>> 2
  if (buf.byteOffset % 4 === 0 && new Uint8Array(new Uint32Array([1]).buffer)[0] === 1) {
    return new Float32Array(buf.buffer, buf.byteOffset, len)
  }
  const out = new Float32Array(len)
  for (let i = 0; i < len; i++) out[i] = buf.readFloatLE(i * 4)
  return out
}

export function dotCosine(a: Float32Array, b: Float32Array): number {
  let sum = 0
  const n = a.length
  for (let i = 0; i < n; i++) sum += a[i]! * b[i]!
  return sum
}

const API_EMBEDDING_USD_PER_MTOK: Record<string, number> = {
  "text-embedding-3-small": 0.02,
  "text-embedding-3-large": 0.13,
  "text-embedding-ada-002": 0.1,
  "gemini-embedding-001": 0.15,
  "text-embedding-004": 0.0,
}

export function estimateApiEmbeddingUsd(model: string, tokens: number): number {
  const rate = API_EMBEDDING_USD_PER_MTOK[model] ?? 0
  if (rate <= 0 || tokens <= 0) return 0
  return Math.round(((tokens * rate) / 1_000_000) * 1_000_000) / 1_000_000
}
