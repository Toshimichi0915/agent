import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { afterEach, expect, test } from "vitest"

import { loadConfig } from "../src/daemon/config.ts"
import { resolvePaths } from "../src/daemon/paths.ts"

const TMP_ROOT = resolve(import.meta.dirname, "../.tmp")
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function loadRaw(raw: Record<string, unknown>) {
  mkdirSync(TMP_ROOT, { recursive: true })
  const dir = mkdtempSync(join(TMP_ROOT, "hortus-cfg-"))
  dirs.push(dir)
  writeFileSync(join(dir, "hortusd.json"), JSON.stringify(raw))
  return loadConfig(resolvePaths(dir))
}

test("omitted data_source_search defaults to zero-knob local embeddinggemma-300m hybrid mode", () => {
  const cfg = loadRaw({})
  expect(cfg.data_source_search.embedding).toEqual({
    mode: "local",
    model: "embeddinggemma-300m",
    provider: null,
    endpoint: null,
    dimensions: null,
    min_cosine: null,
    idle_unload_min: 15,
    auto_download: true,
  })
})

test("local embedding mode validates preset, null api fields, idle_unload_min and min_cosine", () => {
  const e5 = loadRaw({
    data_source_search: { embedding: { mode: "local", model: "multilingual-e5-small", idle_unload_min: 0, auto_download: false, min_cosine: 0.8 } },
  })
  expect(e5.data_source_search.embedding.model).toBe("multilingual-e5-small")
  expect(e5.data_source_search.embedding.idle_unload_min).toBe(0)
  expect(e5.data_source_search.embedding.auto_download).toBe(false)

  expect(() => loadRaw({ data_source_search: { embedding: { mode: "local", model: "unknown-model" } } })).toThrow(/model/)
  expect(() => loadRaw({ data_source_search: { embedding: { mode: "local", provider: "openai" } } })).toThrow(/provider/)
  expect(() => loadRaw({ data_source_search: { embedding: { mode: "local", endpoint: "https://example.com" } } })).toThrow(/endpoint/)
  expect(() => loadRaw({ data_source_search: { embedding: { mode: "local", dimensions: 768 } } })).toThrow(/dimensions/)
  expect(() => loadRaw({ data_source_search: { embedding: { mode: "local", idle_unload_min: -1 } } })).toThrow(/idle_unload_min/)
  expect(() => loadRaw({ data_source_search: { embedding: { mode: "local", min_cosine: 1 } } })).toThrow(/min_cosine/)
  expect(() => loadRaw({ data_source_search: { embedding: { mode: "local", min_cosine: 0 } } })).toThrow(/min_cosine/)
})

test("api embedding mode validates built-in providers, custom endpoints, web domain blocking and dimensions", () => {
  const openai = loadRaw({
    data_source_search: { embedding: { mode: "api", provider: "openai", model: "text-embedding-3-small", dimensions: 512, min_cosine: 0.4 } },
  })
  expect(openai.data_source_search.embedding).toMatchObject({
    mode: "api",
    provider: "openai",
    model: "text-embedding-3-small",
    endpoint: null,
    dimensions: 512,
    min_cosine: 0.4,
  })

  const custom = loadRaw({
    web: { base_domain: "apps.example.net" },
    data_source_search: { embedding: { mode: "api", provider: "my-vllm", endpoint: "https://embed.internal.test/v1/embeddings", model: "bge-m3" } },
  })
  expect(custom.data_source_search.embedding.endpoint).toBe("https://embed.internal.test/v1/embeddings")

  const keylessCustom = loadRaw({
    data_source_search: { embedding: { mode: "api", endpoint: "http://10.0.0.5:8080/v1/embeddings", model: "bge-m3" } },
  })
  expect(keylessCustom.data_source_search.embedding.provider).toBeNull()

  expect(() => loadRaw({ data_source_search: { embedding: { mode: "api", provider: "openai" } } })).toThrow(/model/)
  expect(() => loadRaw({ data_source_search: { embedding: { mode: "api", provider: "anthropic", model: "x" } } })).toThrow(/provider/)
  expect(() => loadRaw({ data_source_search: { embedding: { mode: "api", endpoint: "https://user:pass@embed.test/v1/embeddings", model: "m" } } })).toThrow(
    /userinfo|user/i,
  )
  expect(() =>
    loadRaw({
      web: { base_domain: "apps.example.net" },
      data_source_search: { embedding: { mode: "api", endpoint: "https://foo.apps.example.net/v1/embeddings", model: "m" } },
    }),
  ).toThrow(/web\.base_domain/)
  expect(() =>
    loadRaw({ data_source_search: { embedding: { mode: "api", provider: "embedding:openai", endpoint: "https://embed.test/v1/embeddings", model: "m" } } }),
  ).toThrow(/provider/)
  expect(() => loadRaw({ data_source_search: { embedding: { mode: "api", provider: "openai", model: "m", dimensions: 32 } } })).toThrow(/dimensions/)
})

test("embedding mode off ignores leftover local or api fields so flipping off never bricks startup", () => {
  const cfg = loadRaw({
    data_source_search: {
      embedding: {
        mode: "off",
        provider: "bad:provider",
        endpoint: "ftp://invalid",
        model: "",
        dimensions: 99999,
        min_cosine: 5,
        idle_unload_min: -10,
      },
    },
  })
  expect(cfg.data_source_search.embedding.mode).toBe("off")
})
