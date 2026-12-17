import { createHash } from "node:crypto"
import { readdirSync } from "node:fs"
import { Agent, request } from "node:http"
import { MockAgent } from "undici"
import { expect, test } from "vitest"

import { connectImageCache, imageCacheOf, imageCacheServes } from "../src/daemon/containers/mirror.ts"
import { registryConfigs } from "../src/daemon/containers/registries.ts"
import type { Ctx } from "../src/daemon/context.ts"
import { testContext } from "./helpers.ts"

const sha = (text: string) => `sha256:${createHash("sha256").update(text).digest("hex")}`
const MANIFEST = JSON.stringify({ schemaVersion: 2 })
const JSON_TYPE = { headers: { "content-type": "application/vnd.oci.image.index.v1+json", etag: '"one"' } }

function setup() {
  const ctx = testContext()
  ctx.config.workspaces.min_free_disk_mb = 0
  const upstream = new MockAgent()
  upstream.disableNetConnect()
  ctx.runtime.dispatchers.set("none", upstream as unknown as NonNullable<ReturnType<typeof ctx.runtime.dispatchers.get>>)
  return { ctx, upstream, hub: upstream.get("https://registry-1.docker.io") }
}

function ask(ctx: Ctx, path: string, options: { method?: string; headers?: Record<string, string> } = {}) {
  const agent = new Agent({ keepAlive: false })
  agent.createConnection = () => connectImageCache(ctx, "w1")
  return new Promise<{ status: number; headers: Record<string, unknown>; body: string }>((resolve, reject) => {
    const req = request({ agent, path, method: options.method ?? "GET", headers: options.headers }, (res) => {
      let body = ""
      res.on("data", (chunk) => (body += chunk))
      res.on("end", () => resolve({ status: res.statusCode!, headers: res.headers, body }))
      res.on("error", reject)
    })
    req.on("error", reject)
    req.end()
  })
}

const NGINX = "/v2/docker.io/library/nginx"

test("a public image is fetched once with an anonymous token and then served from the cache", async () => {
  const { ctx, upstream, hub } = setup()
  hub
    .intercept({ path: "/v2/library/nginx/manifests/1" })
    .reply(401, "", { headers: { "www-authenticate": 'Bearer realm="https://auth.docker.io/token",service="registry.docker.io"' } })
  upstream
    .get("https://auth.docker.io")
    .intercept({ path: "/token?service=registry.docker.io&scope=repository%3Alibrary%2Fnginx%3Apull" })
    .reply(200, { token: "anonymous", expires_in: 300 })
  hub.intercept({ path: "/v2/library/nginx/manifests/1", headers: { authorization: "Bearer anonymous" } }).reply(200, MANIFEST, JSON_TYPE)
  const layer = "layer bytes"
  hub
    .intercept({ path: `/v2/library/nginx/blobs/${sha(layer)}`, headers: { authorization: "Bearer anonymous" } })
    .reply(200, layer, { headers: { "content-length": String(layer.length) } })
  for (let i = 0; i < 2; i++) {
    expect(await ask(ctx, `${NGINX}/manifests/1`)).toMatchObject({ status: 200, body: MANIFEST, headers: { "docker-content-digest": sha(MANIFEST) } })
    expect(await ask(ctx, `${NGINX}/blobs/${sha(layer)}`)).toMatchObject({ status: 200, body: layer })
  }
  expect(await ask(ctx, `${NGINX}/blobs/${sha(layer)}`, { headers: { range: "bytes=6-" } })).toMatchObject({ status: 206, body: "bytes" })
  expect(await ask(ctx, `${NGINX}/manifests/${sha(MANIFEST)}`)).toMatchObject({ status: 200, body: MANIFEST })
  const cache = imageCacheOf(ctx)
  expect(cache.bytes).toBeGreaterThan(layer.length)
  expect(cache.purge()).toBeGreaterThan(layer.length)
  expect(readdirSync(ctx.paths.imageCache)).toEqual([])
})

test("asking for the newest version skips the remembered tag but reuses the stored manifest when nothing changed", async () => {
  const { ctx, hub } = setup()
  hub.intercept({ path: "/v2/library/nginx/manifests/latest" }).reply(200, MANIFEST, JSON_TYPE)
  await ask(ctx, `${NGINX}/manifests/latest`)
  imageCacheOf(ctx).forgetTag("nginx:latest")
  hub.intercept({ path: "/v2/library/nginx/manifests/latest" }).reply(200, `${MANIFEST} `, JSON_TYPE)
  expect((await ask(ctx, `${NGINX}/manifests/latest`)).body).toBe(`${MANIFEST} `)
})

test("a layer that doesn't match its digest is refused and not kept", async () => {
  const { ctx, hub } = setup()
  hub.intercept({ path: `/v2/library/nginx/blobs/${sha("good")}` }).reply(200, "evil", { headers: { "content-length": "4" } })
  expect((await ask(ctx, `${NGINX}/blobs/${sha("good")}`)).status).toBe(502)
  expect(readdirSync(ctx.paths.imageCache)).toEqual([])
})

test("a layer too large to cache is passed through without being stored", async () => {
  const { ctx, hub } = setup()
  ctx.config.containers.max_blob_mb = 0
  hub
    .intercept({ path: `/v2/library/nginx/blobs/${sha("big")}` })
    .reply(200, "big", { headers: { "content-length": "3" } })
    .times(2)
  expect(await ask(ctx, `${NGINX}/blobs/${sha("big")}`)).toMatchObject({ status: 200, body: "big" })
  expect(readdirSync(ctx.paths.imageCache)).toEqual([])
})

test("the cache makes room by dropping what was used longest ago", async () => {
  const { ctx, hub } = setup()
  const layers = ["a", "b", "c"].map((letter) => letter.repeat(600 * 1024))
  ctx.config.containers.registry_cache_max_mb = 1
  ctx.config.containers.max_blob_mb = 1
  for (const layer of layers) {
    hub.intercept({ path: `/v2/library/nginx/blobs/${sha(layer)}` }).reply(200, layer, { headers: { "content-length": String(layer.length) } })
    expect((await ask(ctx, `${NGINX}/blobs/${sha(layer)}`)).status).toBe(200)
  }
  expect(readdirSync(ctx.paths.imageCache)).toEqual([sha(layers[2]!).slice("sha256:".length)])
})

test("only reading public images of known registries is possible", async () => {
  const { ctx, hub } = setup()
  expect((await ask(ctx, "/v2/")).status).toBe(200)
  expect((await ask(ctx, "/v2/registry.internal/x/manifests/1")).status).toBe(404)
  expect((await ask(ctx, "/v2/docker.io/../../etc/passwd")).status).toBe(404)
  expect((await ask(ctx, `${NGINX}/blobs/uploads/`, { method: "POST" })).status).toBe(405)
  hub.intercept({ path: "/v2/acme/private/manifests/1" }).reply(403, "")
  expect((await ask(ctx, "/v2/docker.io/acme/private/manifests/1")).status).toBe(404)
})

test("sandboxes use the cache for public registries unless it is off, and never for a pull that signs in", () => {
  const ctx = testContext()
  expect(registryConfigs(ctx.config).cached).toContain("198.18.0.4:5000")
  expect(registryConfigs(ctx.config).direct).not.toContain("198.18.0.4")
  expect((["execution", "shell", "service", "web", "check", "plan"] as const).filter((kind) => imageCacheServes(ctx, kind))).toEqual([
    "execution",
    "shell",
    "service",
  ])
  ctx.config.containers.registry_cache_enabled = false
  expect(registryConfigs(ctx.config).cached).not.toContain("198.18.0.4")
  expect(imageCacheServes(ctx, "execution")).toBe(false)
})
