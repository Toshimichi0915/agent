import { generateKeyPairSync } from "node:crypto"
import { expect, test } from "vitest"

import type { Ctx } from "../src/daemon/context.ts"
import { createDataSource, getDataSource, searchDocuments, updateDataSource, type DataSourceInput } from "../src/daemon/core/data-sources.ts"
import { createIntegration } from "../src/daemon/core/integrations.ts"
import { discordSnowflake, syncDataSource } from "../src/daemon/core/sync.ts"
import type { Snapshot } from "../src/shared/model.ts"
import { client } from "./client.ts"
import { world, type World } from "./helpers.ts"
import { API_BASE, fakePlatform, reply, type PlatformRequest } from "./platform.ts"

const docs = (ctx: Ctx, dataSourceId: string) =>
  ctx.db.all<{ doc_id: string; title: string; author: string; body: string }>(
    "SELECT doc_id, title, author, body FROM data_source_documents WHERE data_source_id = ? ORDER BY doc_id",
    dataSourceId,
  )
const slackTs = (secondsAgo: number) => (Date.now() / 1000 - secondsAgo).toFixed(6)

function synced(w: World, kind: "slack" | "discord" | "github", config: Record<string, string>, sourceConfig: object, extra: Partial<DataSourceInput> = {}) {
  const integrationId = createIntegration(w.ctx, w.root, { name: kind, platform: kind, config: { ...config, api_base: API_BASE } })
  const input: DataSourceInput = {
    name: `${kind}-source`,
    integrationId,
    confidentiality: "PRIVATE",
    integrity: "TAINTED",
    sourceConfig: JSON.stringify(sourceConfig),
    acl: [{ kind: "group", id: w.team }],
    ...extra,
  }
  const { id } = createDataSource(w.ctx, w.root, { ...input, kind })
  return { id, input, integrationId }
}

test("a Slack source stores each thread as one document and only fetches what changed", async () => {
  const w = world()
  const { ctx } = w
  const root = slackTs(3600)
  const replyTs = slackTs(3000)
  const messages: Record<string, unknown>[] = [
    { ts: slackTs(100), user: "U2", text: "Deploy finished" },
    { ts: root, user: "U1", text: "Should we use canary deploys?\nMore detail here", reply_count: 1, latest_reply: replyTs },
    { ts: slackTs(7200), user: "U1", subtype: "channel_join", text: "joined" },
  ]
  const slack = await fakePlatform(ctx, {
    "GET /conversations.history": () => ({ ok: true, messages }),
    "GET /conversations.replies": () => ({
      ok: true,
      messages: [messages[1], { ts: replyTs, user: "U2", text: "Yes, starting next sprint", files: [{ name: "plan.pdf" }] }],
    }),
    "GET /users.info": (request: PlatformRequest) => ({
      ok: true,
      user: { name: request.query.user!.toLowerCase(), real_name: request.query.user === "U1" ? "Alice Example" : "" },
    }),
  })
  const { id } = synced(w, "slack", { bot_token: "xoxb-token", signing_secret: "s" }, { channels: ["C0123ABCD"] })

  await syncDataSource(ctx, id)
  expect(slack.requests[0]).toMatchObject({ authorization: "Bearer xoxb-token", query: { channel: "C0123ABCD", limit: "200" } })
  expect(docs(ctx, id)).toMatchObject([
    { doc_id: `C0123ABCD/${root}`, title: "Should we use canary deploys?", author: "Alice Example" },
    { doc_id: `C0123ABCD/${messages[0]!.ts as string}`, title: "Deploy finished", author: "u2" },
  ])
  const thread = docs(ctx, id)[0]!.body.split("\n")
  expect(thread[0]).toMatch(/^\[.+Z\] Alice Example: Should we use canary deploys\?$/)
  expect(thread.at(-1)).toMatch(/u2: Yes, starting next sprint \[files: plan\.pdf\]$/)
  expect(searchDocuments(ctx, [id], { q: "canary" })).toHaveLength(1)
  expect(getDataSource(ctx, id)!.last_sync).not.toBeNull()

  const before = slack.requests.length
  await syncDataSource(ctx, id)
  expect(slack.requests.slice(before).map((request) => request.path)).toEqual(["/conversations.history"])

  const later = slackTs(10)
  messages[1] = { ...messages[1], reply_count: 2, latest_reply: later }
  slack.routes["GET /conversations.replies"] = () => ({ ok: true, messages: [messages[1], { ts: later, user: "U1", text: "Shipped the canary" }] })
  await syncDataSource(ctx, id)
  expect(docs(ctx, id)).toHaveLength(2)
  expect(docs(ctx, id)[0]!.body).toContain("Shipped the canary")
})

test("a Discord source pages forward from where it left off", async () => {
  const w = world()
  const { ctx } = w
  const first = discordSnowflake(Date.now() - 60_000)
  const second = discordSnowflake(Date.now() - 30_000)
  const message = (id: string, content: string) => ({
    id,
    content,
    timestamp: new Date().toISOString(),
    author: { id: "9", username: "mika", global_name: "Mika" },
    attachments: [],
  })
  const discord = await fakePlatform(ctx, {
    "GET /channels/555/messages": (request: PlatformRequest) =>
      BigInt(request.query.after!) < BigInt(first) ? [message(second, "second message"), message(first, "first message")] : [],
  })
  const { id } = synced(w, "discord", { bot_token: "bot-token" }, { channels: ["555"] })

  await syncDataSource(ctx, id)
  expect(discord.requests[0]!.authorization).toBe("Bot bot-token")
  expect(docs(ctx, id)).toMatchObject([
    { doc_id: `555/${first}`, title: "first message", author: "Mika" },
    { doc_id: `555/${second}`, title: "second message" },
  ])
  await syncDataSource(ctx, id)
  expect(discord.requests.at(-1)!.query.after).toBe(second)
  expect(docs(ctx, id)).toHaveLength(2)
})

test("a GitHub source signs in as the App, stores issues with their comments and honours the include filter", async () => {
  const w = world()
  const { ctx } = w
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  })
  const issue = (number: number, extra: object = {}) => ({
    number,
    title: `Issue ${number}`,
    body: `Body of ${number}`,
    state: "open",
    html_url: `https://github.example/acme/app/issues/${number}`,
    created_at: "2026-11-01T00:00:00Z",
    updated_at: `2026-11-0${number}T00:00:00Z`,
    comments: 0,
    user: { login: "octo" },
    labels: [{ name: "bug" }],
    ...extra,
  })
  const github = await fakePlatform(ctx, {
    "GET /repos/acme/app/installation": () => ({ id: 77 }),
    "POST /app/installations/77/access_tokens": () => ({ token: "ghs_installation", expires_at: new Date(Date.now() + 3600_000).toISOString() }),
    "GET /repos/acme/app/issues": () => [issue(1, { comments: 1 }), issue(2, { pull_request: {} })],
    "GET /repos/acme/app/issues/1/comments": () => [{ body: "Reproduced on main", created_at: "2026-11-02T00:00:00Z", user: { login: "hubot" } }],
  })
  const { id } = synced(w, "github", { app_id: "4815", private_key: privateKey }, { repo: "acme/app", include: ["issues"] })

  await syncDataSource(ctx, id)
  const [header, payload] = github.requests[0]!.authorization!.replace("Bearer ", "").split(".")
  expect(JSON.parse(Buffer.from(header!, "base64url").toString())).toEqual({ alg: "RS256", typ: "JWT" })
  expect(JSON.parse(Buffer.from(payload!, "base64url").toString())).toMatchObject({ iss: "4815" })
  expect(github.calls("GET /repos/acme/app/issues")[0]).toMatchObject({
    authorization: "Bearer ghs_installation",
    query: { state: "all", sort: "updated", direction: "asc" },
  })
  expect(docs(ctx, id)).toMatchObject([{ doc_id: "issues/1", title: "#1 Issue 1", author: "octo" }])
  expect(docs(ctx, id)[0]!.body).toContain("labels: bug")
  expect(docs(ctx, id)[0]!.body).toContain("@hubot (2026-11-02T00:00:00Z):\nReproduced on main")

  await syncDataSource(ctx, id)
  expect(github.calls("POST /app/installations/77/access_tokens")).toHaveLength(1)
  expect(github.calls("GET /repos/acme/app/issues").at(-1)!.query.since).toBe("2026-11-02T00:00:00Z")
  expect(github.calls("GET /repos/acme/app/issues/1/comments")).toHaveLength(1)
})

test("a Slack backfill whose saved position has expired starts that pass again", async () => {
  const w = world()
  const { ctx } = w
  const start = Date.now() / 1000
  let expired = false
  await fakePlatform(ctx, {
    "GET /conversations.history": (request: PlatformRequest) => {
      const page = Number(request.query.cursor ?? "0")
      if (expired && page === 50) return { ok: false, error: "invalid_cursor" }
      return {
        ok: true,
        messages: [{ ts: (start - 60 - page * 10).toFixed(6), username: "bot", text: `message ${page}` }],
        response_metadata: { next_cursor: page < 51 ? String(page + 1) : "" },
      }
    },
  })
  const { id } = synced(w, "slack", { bot_token: "xoxb-token", signing_secret: "s" }, { channels: ["C0123ABCD"] })

  await syncDataSource(ctx, id)
  expect(docs(ctx, id)).toHaveLength(50)
  expired = true
  await syncDataSource(ctx, id)
  expired = false
  await syncDataSource(ctx, id)
  expect(docs(ctx, id)).toHaveLength(52)
  expect(JSON.parse(getDataSource(ctx, id)!.cursor!)).toEqual({ C0123ABCD: (start - 60).toFixed(6) })
})

test("a synced document that is too large is cut to fit instead of failing the run", async () => {
  const w = world()
  const { ctx } = w
  await fakePlatform(ctx, {
    "GET /channels/555/messages": (request: PlatformRequest) =>
      request.query.after === "1"
        ? []
        : [{ id: "1", content: "é".repeat(2_200_000), timestamp: new Date().toISOString(), author: { id: "9", username: "mika" } }],
  })
  const { id } = synced(w, "discord", { bot_token: "bot-token" }, { channels: ["555"] })

  await syncDataSource(ctx, id)
  const body = docs(ctx, id)[0]!.body
  expect(Buffer.byteLength(body)).toBeLessThanOrEqual(4 * 1024 * 1024)
  expect(body).toMatch(/é\n\n\[truncated: .+\]$/)
  expect(JSON.parse(getDataSource(ctx, id)!.cursor!)).toEqual({ "555": "1" })
})

test("a GitHub issue that changes while a long list is being paged is not skipped", async () => {
  const w = world()
  const { ctx } = w
  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  })
  const yesterday = Date.now() - 86400_000
  const minute = (n: number) => new Date(yesterday + n * 60_000).toISOString()
  const issues = Array.from({ length: 101 }, (_, index) => ({
    number: index + 1,
    title: `Issue ${index + 1}`,
    body: "",
    state: "open",
    html_url: `https://github.example/acme/app/issues/${index + 1}`,
    created_at: minute(0),
    updated_at: minute(index + 1),
    comments: 0,
    user: { login: "octo" },
    labels: [],
  }))
  await fakePlatform(ctx, {
    "GET /repos/acme/app/installation": () => ({ id: 77 }),
    "POST /app/installations/77/access_tokens": () => ({ token: "ghs", expires_at: new Date(Date.now() + 3600_000).toISOString() }),
    "GET /repos/acme/app/issues": (request: PlatformRequest) => {
      const page = Number(request.query.page ?? "1")
      const listed = issues
        .filter((issue) => issue.updated_at >= (request.query.since ?? ""))
        .sort((a, b) => a.updated_at.localeCompare(b.updated_at))
        .slice((page - 1) * 100, page * 100)
        .map((issue) => ({ ...issue }))
      issues[0]!.updated_at = minute(500)
      return listed
    },
  })
  const { id } = synced(w, "github", { app_id: "1", private_key: privateKey }, { repo: "acme/app" })

  await syncDataSource(ctx, id)
  expect(docs(ctx, id)).toHaveLength(101)
  expect(JSON.parse(getDataSource(ctx, id)!.cursor!)).toEqual({ since: minute(500) })
})

test("a failed sync is shown to System Admins, and changing the source starts over with a clean slate", async () => {
  const w = world()
  const { ctx, root, alice } = w
  const messages = [{ ts: slackTs(100), user: "U1", text: "from the first channel" }]
  const slack = await fakePlatform(ctx, {
    "GET /conversations.history": () => ({ ok: false, error: "not_in_channel" }),
    "GET /users.info": () => ({ ok: true, user: { name: "alice" } }),
  })
  const { id, input } = synced(w, "slack", { bot_token: "xoxb-token", signing_secret: "s" }, { channels: ["C0123ABCD"] })
  const errorSeenBy = async (user: typeof root) =>
    (await client(ctx, user).json<Snapshot>("GET", "/api/snapshot")).dataSources.find((dataSource) => dataSource.id === id)?.syncError

  expect((await client(ctx, alice)("POST", `/api/data-sources/${id}/sync`)).status).toBe(403)
  const failed = await client(ctx, root)("POST", `/api/data-sources/${id}/sync`)
  expect(failed.status).toBe(502)
  expect(((await failed.json()) as { error: { message: string } }).error.message).toBe(
    "Channel C0123ABCD: Slack: conversations.history failed (not_in_channel)",
  )
  expect(await errorSeenBy(root)).toContain("not_in_channel")

  slack.routes["GET /conversations.history"] = () => ({ ok: true, messages })
  await client(ctx, root).json("POST", `/api/data-sources/${id}/sync`)
  expect(await errorSeenBy(root)).toBeNull()
  expect(docs(ctx, id)).toHaveLength(1)
  expect(getDataSource(ctx, id)!.cursor).toContain("C0123ABCD")

  updateDataSource(ctx, root, id, { ...input, sourceConfig: '{"channels":["C0999ZZZZ"]}' })
  expect(docs(ctx, id)).toEqual([])
  expect(getDataSource(ctx, id)!.cursor).toBeNull()
})

test("connectors reach the platform through the egress policy", async () => {
  const w = world()
  const { ctx, root } = w
  await fakePlatform(ctx, { "GET /conversations.history": () => reply(200, { ok: true, messages: [] }) })
  const integrationId = createIntegration(ctx, root, {
    name: "internal",
    platform: "slack",
    config: { bot_token: "t", signing_secret: "s", api_base: "http://10.0.0.5" },
  })
  const { id } = createDataSource(ctx, root, {
    name: "chat",
    kind: "slack",
    integrationId,
    confidentiality: "PUBLIC",
    integrity: "TAINTED",
    sourceConfig: '{"channels":["C1"]}',
    acl: [],
  })
  await expect(syncDataSource(ctx, id)).rejects.toThrow(/not allowed/)
})

test("synced documents link to where they came from", async () => {
  const w = world()
  const { ctx } = w
  const linkOf = (dataSourceId: string) =>
    ctx.db
      .all<{ link: string | null }>("SELECT json_extract(metadata, '$.source_url') AS link FROM data_source_documents WHERE data_source_id = ?", dataSourceId)
      .map((row) => row.link)
  const ts = slackTs(60)
  const snowflake = discordSnowflake(Date.now() - 60_000)
  const platform = await fakePlatform(ctx, {
    "GET /conversations.history": () => ({ ok: true, messages: [{ ts, user: "U1", text: "hi" }] }),
    "GET /users.info": () => ({ ok: true, user: { name: "mika" } }),
    "GET /channels/555/messages": (request: PlatformRequest) =>
      BigInt(request.query.after!) < BigInt(snowflake)
        ? [{ id: snowflake, content: "hi", timestamp: new Date().toISOString(), author: { id: "9", username: "mika" }, attachments: [] }]
        : [],
  })
  const slack = synced(w, "slack", { bot_token: "t", signing_secret: "s" }, { channels: ["C1"] })
  await syncDataSource(ctx, slack.id)
  expect(linkOf(slack.id)).toEqual([null])

  platform.routes["GET /auth.test"] = () => ({ ok: true, url: "https://acme.slack.com/" })
  platform.routes["GET /channels/555"] = () => ({ id: "555", guild_id: "777" })
  ctx.db.run("UPDATE data_sources SET cursor = NULL WHERE id = ?", slack.id)
  await syncDataSource(ctx, slack.id)
  expect(linkOf(slack.id)).toEqual([`https://acme.slack.com/archives/C1/p${ts.replace(".", "")}`])

  const looked = synced(w, "discord", { bot_token: "t" }, { channels: ["555"] })
  await syncDataSource(ctx, looked.id)
  expect(linkOf(looked.id)).toEqual([`https://discord.com/channels/777/555/${snowflake}`])
})
