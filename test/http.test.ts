import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"

import { contentSecurityPolicy, createApp } from "../src/daemon/http/app.ts"
import type { Snapshot } from "../src/shared/model.ts"
import { client, ORIGIN, status } from "./client.ts"
import { addGroup, envCredential, mcpServer, world } from "./helpers.ts"

test("the CSP pins connect-src to the Console's own WebSocket origin", () => {
  expect(contentSecurityPolicy("https://hortus.example.net")).toBe(
    "default-src 'self'; connect-src 'self' wss://hortus.example.net; img-src 'self' data: blob:; object-src 'none'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'",
  )
  expect(contentSecurityPolicy("http://localhost:7443")).toContain("connect-src 'self' ws://localhost:7443;")
})

test("every response carries the security headers", async () => {
  const { ctx } = world()
  const res = await client(ctx)("GET", "/api/auth/state")
  expect(res.headers.get("content-security-policy")).toBe(contentSecurityPolicy(ctx.config.console.base_url))
  expect(res.headers.get("referrer-policy")).toBe("no-referrer")
  expect(res.headers.get("x-content-type-options")).toBe("nosniff")
})

test("cookie-authenticated mutations require same-origin headers and X-Hortus", async () => {
  const { ctx, root } = world()
  const api = client(ctx, root)
  const post = (headers: Record<string, string>) => api("POST", "/api/groups", { name: "g" + Math.random() }, headers)
  expect((await post({})).status).toBe(200)
  expect((await post({ "sec-fetch-site": "same-origin" })).status).toBe(200)
  expect((await post({ "x-hortus": "" })).status).toBe(403)
  expect((await post({ origin: "https://evil.example" })).status).toBe(403)
  expect((await post({ host: "evil.example" })).status).toBe(403)
  expect((await post({ "sec-fetch-site": "cross-site" })).status).toBe(403)
  expect((await post({ "sec-fetch-site": "same-site" })).status).toBe(403)
  for (const path of ["/api/auth/login", "/api/auth/enroll", "/api/auth/passkey/options", "/api/auth/passkey/login"]) {
    for (const headers of [{ origin: "https://evil.example" }, { "x-hortus": "" }, { host: "evil.example" }] as Record<string, string>[]) {
      expect((await client(ctx)("POST", path, { username: "root", password: "x" }, headers)).status).toBe(403)
    }
  }
})

test("members only see their own tenancy, and secrets never leave the server", async () => {
  const { ctx, root, alice, bob, carol, team, teamWs, aliceWs } = world()
  envCredential(ctx, alice, `user:${alice.id}`, "alice-token")
  const shared = envCredential(ctx, alice, `group:${team}`, "team-token")
  mcpServer(ctx, alice, `group:${team}`, "tracker")
  envCredential(ctx, root, "global", "ops-only", ["OPS"], [{ kind: "user", id: root.id }])
  await client(ctx, alice).json("PUT", `/api/workspaces/${teamWs}/resources/credential/${shared}`)

  const asBob = await client(ctx, bob).json<Snapshot>("GET", "/api/snapshot")
  expect(asBob.workspaces.map((w) => w.id)).toEqual([teamWs])
  expect(asBob.workspaces[0]!.enabledCredentialIds).toEqual([shared])
  expect(asBob.credentials.map((c) => c.name)).toEqual(["team-token"])
  expect(asBob.mcpServers.map((m) => m.name)).toEqual(["tracker"])
  expect(asBob.users.map((u) => u.username)).toEqual(["alice", "bob"])
  expect(asBob.enrollCodes).toEqual([])

  const asCarol = await client(ctx, carol).json<Snapshot>("GET", "/api/snapshot")
  expect(asCarol).toMatchObject({ workspaces: [], credentials: [], mcpServers: [], groups: [] })
  expect(asCarol.users.map((u) => u.username)).toEqual(["carol"])

  const asRoot = await client(ctx, root).json<Snapshot>("GET", "/api/snapshot")
  expect(asRoot.workspaces.map((w) => w.id).sort()).toEqual([teamWs, aliceWs].sort())
  expect(asRoot.credentials).toHaveLength(3)
  for (const snapshot of [asBob, asRoot]) {
    const text = JSON.stringify(snapshot)
    expect(text).not.toContain("secret-value")
    expect(text).not.toContain("super-secret-token")
    expect(text).not.toContain("password_hash")
  }
})

test("non-secret values stay readable so they can be edited", async () => {
  const { ctx, alice } = world()
  const api = client(ctx, alice)
  const { id } = await api.json("POST", "/api/credentials", {
    scope: `user:${alice.id}`,
    kind: "env",
    name: "aws",
    confidentiality: "PRIVATE",
    env: [
      { key: "AWS_REGION", value: "ap-northeast-1", secret: false },
      { key: "AWS_SECRET_ACCESS_KEY", value: "abcd1234abcd1234" },
    ],
  })
  const env = (await api.json<Snapshot>("GET", "/api/snapshot")).credentials[0]!.env
  expect(env).toEqual([
    { key: "AWS_REGION", value: "ap-northeast-1", secret: false },
    { key: "AWS_SECRET_ACCESS_KEY", value: null, secret: true },
  ])
  expect(await status(api.json("PUT", `/api/credentials/${id}`, { name: "aws", confidentiality: "PRIVATE", env: [...env, { key: "NEW", value: null }] }))).toBe(
    400,
  )
  await api.json("PUT", `/api/credentials/${id}`, { name: "aws2", confidentiality: "PRIVATE", env })
  expect((await api.json<Snapshot>("GET", "/api/snapshot")).credentials[0]).toMatchObject({ name: "aws2", env })
})

test("workspace endpoints answer 404 to people outside the workspace", async () => {
  const { ctx, carol, teamWs } = world()
  const api = client(ctx, carol)
  expect(await status(api.json("PATCH", `/api/workspaces/${teamWs}`, { name: "mine now" }))).toBe(404)
  expect(await status(api.json("DELETE", `/api/workspaces/${teamWs}`))).toBe(404)
  expect(await status(api.json("PUT", `/api/workspaces/${teamWs}/resources/credential/x`))).toBe(404)
})

test("a live stream is told when data changes and is closed on sign-out", async () => {
  const { ctx, alice } = world()
  const api = client(ctx, alice)
  const res = await api("GET", "/api/events")
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader()
  expect((await reader.read()).value).toContain("event: ready")
  await api.json("POST", "/api/workspaces", { name: "second", ownerKind: "user", ownerId: alice.id })
  expect((await reader.read()).value).toContain("event: changed")
  await api.json("POST", "/api/auth/logout")
  expect((await reader.read()).done).toBe(true)
  expect(ctx.runtime.streams.size).toBe(0)
})

test("the built Console is served with an index fallback, cached assets and no path escapes", async () => {
  const { ctx } = world()
  const dist = join(ctx.paths.home, "dist")
  mkdirSync(join(dist, "assets"), { recursive: true })
  writeFileSync(join(dist, "index.html"), "<!doctype html>console")
  writeFileSync(join(dist, "assets/app.js"), "console.log(1)")
  writeFileSync(join(ctx.paths.home, "secret.txt"), "secret")
  const app = createApp(ctx, dist)
  const get = async (path: string) => {
    const res = await app.request(path)
    return { status: res.status, cache: res.headers.get("cache-control"), text: await res.text() }
  }
  expect(await get("/assets/app.js")).toEqual({ status: 200, cache: "public, max-age=31536000, immutable", text: "console.log(1)" })
  expect(await get("/settings/account")).toEqual({ status: 200, cache: "no-cache", text: "<!doctype html>console" })
  expect((await get("/assets/missing.js")).status).toBe(404)
  for (const path of ["/..%2fsecret.txt", "/%2e%2e/secret.txt", "/%E0"]) expect((await get(path)).text).toBe("<!doctype html>console")
  expect((await app.request("/api/auth/state")).headers.get("cache-control")).toBe("no-store")
})

test("each workspace lists the resources it can't use, without revealing ones the viewer can't see", async () => {
  const { ctx, root, alice, bob, carol, team, teamWs, aliceWs } = world()
  const others = addGroup(ctx, "others", [{ user: carol }])
  const hidden = envCredential(ctx, root, "global", "others-only", ["TOKEN"], [{ kind: "group", id: others }])
  const mixed = envCredential(
    ctx,
    root,
    "global",
    "alice-and-others",
    ["MIXED"],
    [
      { kind: "user", id: alice.id },
      { kind: "group", id: others },
    ],
  )
  const shared = envCredential(ctx, root, "global", "team-wide", ["OTHER"], [{ kind: "group", id: team }])
  const snapshot = await client(ctx, alice).json<Snapshot>("GET", "/api/snapshot")
  const ineligible = (id: string) => snapshot.workspaces.find((w) => w.id === id)!.ineligibleIds
  expect(snapshot.groups.map((g) => g.id)).not.toContain(others)
  expect(ineligible(teamWs).filter((id) => id.startsWith("cred_"))).toEqual([mixed])
  expect(ineligible(aliceWs).filter((id) => id.startsWith("cred_"))).toEqual([])
  expect(JSON.stringify(snapshot)).not.toContain(hidden)
  expect(snapshot.credentials.map((c) => c.id).sort()).toEqual([mixed, shared].sort())
  expect(snapshot.users.find((u) => u.id === bob.id)).toMatchObject({ hasPassword: null, passkeyCount: null })
})

test("a malformed JSON body is answered with 400, not 500", async () => {
  const { ctx, root } = world()
  const headers = { origin: ORIGIN, host: "localhost:7443", "x-hortus": "1", "content-type": "application/json" }
  const res = await client(ctx, root).raw("/api/groups", { method: "POST", headers, body: "{not json" })
  expect(res.status).toBe(400)
})
