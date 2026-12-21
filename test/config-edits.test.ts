import { execFileSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { expect, test } from "vitest"

import type { Config } from "../src/daemon/config.ts"
import type { Ctx } from "../src/daemon/context.ts"
import { setProvider } from "../src/daemon/llm/index.ts"
import { client } from "./client.ts"
import { world } from "./helpers.ts"

const read = (ctx: Ctx) => JSON.parse(readFileSync(ctx.paths.config, "utf8")) as Config

function edit(ctx: Ctx, change: (config: Config) => void): void {
  const config = read(ctx)
  change(config)
  writeFileSync(ctx.paths.config, JSON.stringify(config))
}

function setup() {
  const w = world()
  const admin = client(w.ctx, w.root)
  const network = { dnsResolvers: ["9.9.9.9"], internalDnsZones: [], egressDenyCidrs: w.ctx.config.network.egress_deny_cidrs, egressAllowCidrs: [] }
  const refusal = async (method: string, path: string, body?: unknown) => {
    const before = { file: readFileSync(w.ctx.paths.config, "utf8"), running: structuredClone(w.ctx.config) }
    const error = await admin.json(method, path, body).then(
      () => "",
      (e: Error) => e.message,
    )
    expect(readFileSync(w.ctx.paths.config, "utf8")).toBe(before.file)
    expect(w.ctx.config).toEqual(before.running)
    return error
  }
  return { ...w, admin, network, refusal }
}

test("a Console edit keeps what a person changed in hortusd.json while the daemon runs", async () => {
  const { ctx, admin, network } = setup()
  edit(ctx, (config) => {
    config.relay.endpoint = "relay.example.net"
    config.network.internal_dns_zones = [{ zone: "corp.example", resolver: "10.0.0.53" }]
    config.limits.max_personal_workspaces_per_user = 9
  })
  await admin.json("PUT", "/api/admin/network", network)
  await admin.json("PUT", "/api/admin/limits", { globalDailyUsd: 12.5 })
  expect(read(ctx)).toMatchObject({
    relay: { endpoint: "relay.example.net" },
    network: { dns_resolvers: ["9.9.9.9"], internal_dns_zones: [{ zone: "corp.example", resolver: "10.0.0.53" }] },
    limits: { global_daily_usd: 12.5, max_personal_workspaces_per_user: 9 },
  })
  expect(ctx.config.network).toMatchObject({ dns_resolvers: ["9.9.9.9"], internal_dns_zones: [] })
  expect(ctx.config.relay.endpoint).toBeNull()
  expect(ctx.config.limits).toMatchObject({ global_daily_usd: 12.5, max_personal_workspaces_per_user: 5 })
})

test("a Console edit keeps what another process changed in hortusd.json while the daemon runs", async () => {
  const { ctx, admin } = setup()
  const script = `
    import { editConfigFile } from ${JSON.stringify(new URL("../src/daemon/config.ts", import.meta.url).href)}
    editConfigFile({ config: process.argv[1] }, (config) => { config.web.base_domain = "apps.example.net" })`
  execFileSync(process.execPath, ["--input-type=module", "-e", script, ctx.paths.config])
  await admin.json("PUT", "/api/admin/limits", { globalDailyUsd: 7 })
  expect(read(ctx)).toMatchObject({ web: { base_domain: "apps.example.net" }, limits: { global_daily_usd: 7 } })
  expect(ctx.config.web.base_domain).toBeNull()
  expect(readdirSync(ctx.paths.home).filter((name) => name.endsWith(".tmp"))).toEqual([])
})

test("editing a model preset in the Console keeps the presets and settings changed in the file", async () => {
  const { ctx, admin } = setup()
  setProvider(ctx, "openai", { api: "openai_responses", apiKey: "sk-test" })
  const second = { ...read(ctx).model_presets[0]!, id: "by-hand", name: "By hand" }
  edit(ctx, (config) => {
    config.model_presets[0]!.description = "Written by hand"
    config.model_presets.push(second)
  })
  await admin.json("PUT", "/api/admin/model-presets/default", { name: "Everyday" })
  await admin.json("PUT", "/api/admin/model-presets/default/models/agent", { provider: "openai", model: "gpt-x", usdPerMtok: { input: 1, output: 2 } })
  expect(read(ctx).model_presets).toMatchObject([
    { id: "default", name: "Everyday", description: "Written by hand", models: { agent: { model: "gpt-x" } } },
    { id: "by-hand" },
  ])
  expect(ctx.config.model_presets).toHaveLength(1)
  expect(ctx.config.model_presets[0]).toMatchObject({ name: "Everyday", description: "" })
})

test("a Console edit is refused and changes nothing while hortusd.json has a mistake in it", async () => {
  const { ctx, network, refusal } = setup()
  edit(ctx, (config) => {
    config.console.base_url = "nonsense"
  })
  expect(await refusal("PUT", "/api/admin/limits", { globalDailyUsd: 7 })).toContain("console.base_url must start with http:// or https://.")
  writeFileSync(ctx.paths.config, "{ not json")
  expect(await refusal("PUT", "/api/admin/network", network)).toContain("has a mistake in it. Correct the file and try again.")
})

test("a Console edit that doesn't fit the edited file is refused and changes nothing", async () => {
  const { ctx, refusal } = setup()
  edit(ctx, (config) => {
    config.model_presets = [{ ...config.model_presets[0]!, id: "other", name: "Other" }]
    config.default_model_preset = "other"
  })
  expect(await refusal("PUT", "/api/admin/model-presets/default", { name: "Everyday" })).toContain("this preset is no longer in")
  expect(await refusal("POST", "/api/admin/model-presets", { name: "Other", copyFrom: "default" })).toContain("doesn't fit what it says now")
})

test("a Console edit writes the running settings when hortusd.json was deleted", async () => {
  const { ctx, admin } = setup()
  ctx.config.limits.max_personal_workspaces_per_user = 8
  rmSync(ctx.paths.config)
  await admin.json("PUT", "/api/admin/limits", { globalDailyUsd: 7 })
  expect(existsSync(ctx.paths.config)).toBe(true)
  expect(read(ctx).limits).toMatchObject({ global_daily_usd: 7, max_personal_workspaces_per_user: 8 })
})
