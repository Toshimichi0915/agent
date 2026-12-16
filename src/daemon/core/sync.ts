import type { Ctx } from "../context.ts"
import { nowIso } from "../crypto.ts"
import type { UserRow } from "../db/rows.ts"
import { ApiError, notFound } from "../errors.ts"
import { cached, discord, github, slack } from "../platforms.ts"
import { requireSysAdmin } from "./acl.ts"
import { fitBody, getDataSource, getDocument, sourceConfigOf, upsertDocumentAsync, type DataSourceRow, type DocumentInput } from "./data-sources.ts"
import { getIntegration, type IntegrationRow } from "./integrations.ts"

type Cursor = Record<string, string>
type Connector = (ctx: Ctx, dataSource: DataSourceRow, integration: IntegrationRow, cursor: Cursor) => Promise<Cursor>

class PartialSync extends ApiError {
  readonly cursor: Cursor

  constructor(cursor: Cursor, message: string) {
    super(502, "platform_error", message)
    this.cursor = cursor
  }
}

async function eachChannel(channels: string[], next: Cursor, sync: (channel: string) => Promise<void>): Promise<Cursor> {
  const failures: string[] = []
  for (const channel of channels) await sync(channel).catch((error: Error) => failures.push(`Channel ${channel}: ${error.message}`))
  if (failures.length) throw new PartialSync(next, failures.join(" "))
  return next
}

const SLACK_MAX_PAGES = 50
const MAX_PAGES = 10
const GITHUB_PAGE = 100
const THREAD_LOOKBACK_S = 3 * 24 * 3600
const DISCORD_EPOCH_MS = 1420070400000n
const SLACK_SUBTYPES = new Set([undefined, "file_share", "thread_broadcast", "bot_message"])

const firstLine = (text: string) => text.trim().split("\n")[0]!.slice(0, 120)
const slackIso = (ts: string) => new Date(Number(ts) * 1000).toISOString()
export const discordSnowflake = (ms: number) => String((BigInt(ms) - DISCORD_EPOCH_MS) << 22n)

const store = (ctx: Ctx, dataSource: DataSourceRow, doc: DocumentInput) => upsertDocumentAsync(ctx, dataSource, { ...doc, body: fitBody(doc.body) })

type SlackMessage = {
  ts: string
  user?: string
  username?: string
  text?: string
  subtype?: string
  reply_count?: number
  latest_reply?: string
  files?: { name: string }[]
}
type SlackHistory = { messages: SlackMessage[]; response_metadata?: { next_cursor?: string } }

function slackUsers(ctx: Ctx, integration: IntegrationRow): (id: string | undefined) => Promise<string> {
  const names = new Map<string, Promise<string>>()
  return (id) => {
    if (!id) return Promise.resolve("unknown")
    let name = names.get(id)
    if (!name) {
      name = cached(ctx, integration, `user:${id}`, async () => {
        const { user } = await slack<{ user: { real_name?: string; name: string } }>(ctx, integration, "users.info", { query: { user: id } })
        return user.real_name || user.name
      }).catch(() => id)
      names.set(id, name)
    }
    return name
  }
}

const once = <T>(load: () => Promise<T>) => {
  let value: Promise<T> | undefined
  return () => (value ??= load())
}

const syncSlack: Connector = async (ctx, dataSource, integration, cursor) => {
  const next = { ...cursor }
  const userName = slackUsers(ctx, integration)
  const teamUrl = once(() =>
    cached(ctx, integration, "team-url", async () => (await slack<{ url: string }>(ctx, integration, "auth.test")).url).catch(() => null),
  )
  return eachChannel(sourceConfigOf<"slack">(dataSource).channels, next, async (channel) => {
    const unfinished = { page: `${channel}/page`, oldest: `${channel}/oldest`, newest: `${channel}/newest` }
    const since = Number(cursor[channel] ?? Date.now() / 1000 - ctx.config.integrations.backfill_days * 86400)
    const resumed = cursor[unfinished.page]
    const oldest = resumed ? cursor[unfinished.oldest] : Math.min(since, Date.now() / 1000 - THREAD_LOOKBACK_S).toFixed(6)
    let page: string | undefined = resumed
    let newest = resumed ? Number(cursor[unfinished.newest]) : since
    for (let pages = 0; pages < SLACK_MAX_PAGES; pages++) {
      const leading = !page
      const history: SlackHistory | null = await slack<SlackHistory>(ctx, integration, "conversations.history", {
        query: { channel, oldest, limit: 200, cursor: page },
      }).catch((error: Error) => {
        if (page && page === resumed && error.message.includes("invalid_cursor")) return null
        throw error
      })
      if (!history) {
        page = undefined
        newest = since
        continue
      }
      for (const message of history.messages) {
        const latest = Math.max(Number(message.ts), Number(message.latest_reply ?? 0))
        if (latest <= since || !SLACK_SUBTYPES.has(message.subtype)) continue
        const thread = message.reply_count
          ? (await slack<{ messages: SlackMessage[] }>(ctx, integration, "conversations.replies", { query: { channel, ts: message.ts, limit: 200 } })).messages
          : [message]
        const lines: string[] = []
        for (const entry of thread) {
          const files = entry.files?.length ? ` [files: ${entry.files.map((file) => file.name).join(", ")}]` : ""
          lines.push(`[${slackIso(entry.ts)}] ${entry.username ?? (await userName(entry.user))}: ${entry.text ?? ""}${files}`)
        }
        const team = await teamUrl()
        await store(ctx, dataSource, {
          docId: `${channel}/${message.ts}`,
          title: firstLine(message.text ?? ""),
          author: message.username ?? (await userName(message.user)),
          ts: slackIso(message.ts),
          body: lines.join("\n"),
          metadata: {
            channel,
            thread_ts: message.ts,
            replies: message.reply_count ?? 0,
            ...(team && { source_url: `${team}archives/${channel}/p${message.ts.replace(".", "")}` }),
          },
        })
        if (leading) newest = Math.max(newest, latest)
      }
      page = history.response_metadata?.next_cursor || undefined
      if (!page) break
    }
    for (const key of Object.values(unfinished)) delete next[key]
    if (page) Object.assign(next, { [unfinished.page]: page, [unfinished.oldest]: oldest, [unfinished.newest]: newest.toFixed(6) })
    else next[channel] = newest.toFixed(6)
  })
}

type DiscordMessage = {
  id: string
  content: string
  timestamp: string
  author: { id: string; username: string; global_name?: string | null }
  attachments?: { filename: string; url: string }[]
}

const syncDiscord: Connector = async (ctx, dataSource, integration, cursor) => {
  const next = { ...cursor }
  const { channels, guild_id } = sourceConfigOf<"discord">(dataSource)
  return eachChannel(channels, next, async (channel) => {
    const guild = once(async () => {
      if (guild_id) return guild_id
      const load = async () => (await discord<{ guild_id?: string }>(ctx, integration, `/channels/${channel}`)).guild_id ?? "@me"
      return cached(ctx, integration, `guild:${channel}`, load).catch(() => null)
    })
    let after = cursor[channel] ?? discordSnowflake(Date.now() - ctx.config.integrations.backfill_days * 86400_000)
    for (let pages = 0; pages < MAX_PAGES; pages++) {
      const messages = await discord<DiscordMessage[]>(ctx, integration, `/channels/${channel}/messages`, { query: { after, limit: 100 } })
      if (!messages.length) break
      messages.sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1))
      for (const message of messages) {
        const files = (message.attachments ?? []).map((file) => `\n[file: ${file.filename}]`).join("")
        const server = await guild()
        await store(ctx, dataSource, {
          docId: `${channel}/${message.id}`,
          title: firstLine(message.content),
          author: message.author.global_name ?? message.author.username,
          ts: message.timestamp,
          body: `${message.content}${files}`,
          metadata: {
            channel,
            author_id: message.author.id,
            ...(server && { source_url: `https://discord.com/channels/${server}/${channel}/${message.id}` }),
          },
        })
      }
      after = messages.at(-1)!.id
      next[channel] = after
      if (messages.length < 100) break
    }
  })
}

type GithubIssue = {
  number: number
  title: string
  body: string | null
  state: string
  html_url: string
  created_at: string
  updated_at: string
  comments: number
  user: { login: string } | null
  labels: { name: string }[]
  pull_request?: object
}
type GithubComment = { body: string | null; created_at: string; user: { login: string } | null }

const syncGithub: Connector = async (ctx, dataSource, integration, cursor) => {
  const { repo, include } = sourceConfigOf<"github">(dataSource)
  let since = cursor.since ?? new Date(Date.now() - ctx.config.integrations.backfill_days * 86400_000).toISOString()
  let page = Number(cursor.page ?? 1)
  for (let requests = 0; requests < MAX_PAGES; requests++) {
    const issues = await github<GithubIssue[]>(ctx, integration, repo, "/issues", {
      query: { state: "all", sort: "updated", direction: "asc", per_page: GITHUB_PAGE, since, page },
    })
    for (const issue of issues) {
      const kind = issue.pull_request ? "pulls" : "issues"
      const docId = `${kind}/${issue.number}`
      const known = getDocument(ctx, dataSource.id, docId)
      if (!include.includes(kind) || (known && (JSON.parse(known.metadata) as { updated_at?: string }).updated_at === issue.updated_at)) continue
      const comments = issue.comments
        ? await github<GithubComment[]>(ctx, integration, repo, `/issues/${issue.number}/comments`, { query: { per_page: 100 } })
        : []
      const header = [
        `state: ${issue.state}`,
        ...(issue.labels.length ? [`labels: ${issue.labels.map((label) => label.name).join(", ")}`] : []),
        `url: ${issue.html_url}`,
      ]
      const thread = [{ body: issue.body, created_at: issue.created_at, user: issue.user }, ...comments].map(
        (entry) => `@${entry.user?.login ?? "ghost"} (${entry.created_at}):\n${entry.body ?? ""}`,
      )
      await store(ctx, dataSource, {
        docId,
        title: `#${issue.number} ${issue.title}`,
        author: issue.user?.login ?? "ghost",
        ts: issue.created_at,
        body: `${header.join("\n")}\n\n${thread.join("\n\n---\n\n")}`,
        metadata: { source_url: issue.html_url, state: issue.state, updated_at: issue.updated_at },
      })
    }
    const last = issues.at(-1)?.updated_at ?? since
    page = issues.length === GITHUB_PAGE && last === since ? page + 1 : 1
    since = last
    if (issues.length < GITHUB_PAGE) break
  }
  return { since, ...(page > 1 && { page: String(page) }) }
}

const CONNECTORS: Partial<Record<DataSourceRow["kind"], Connector>> = { slack: syncSlack, discord: syncDiscord, github: syncGithub }

export async function syncDataSource(ctx: Ctx, dataSourceId: string): Promise<void> {
  const dataSource = getDataSource(ctx, dataSourceId)
  const connector = dataSource && CONNECTORS[dataSource.kind]
  const integration = getIntegration(ctx, dataSource?.integration_id)
  if (!dataSource || !connector || !integration) throw notFound("Data source")
  const current = () => getDataSource(ctx, dataSource.id)?.generation === dataSource.generation
  const save = (cursor: Cursor, complete = true) =>
    ctx.db.tx(() => {
      if (current())
        ctx.db.run(
          "UPDATE data_sources SET cursor = ?, last_sync = coalesce(?, last_sync) WHERE id = ?",
          JSON.stringify(cursor),
          complete ? nowIso() : null,
          dataSource.id,
        )
    })
  try {
    save(await connector(ctx, dataSource, integration, JSON.parse(dataSource.cursor ?? "{}") as Cursor))
    if (current()) ctx.runtime.syncErrors.delete(dataSource.id)
  } catch (error) {
    if (error instanceof PartialSync) save(error.cursor, false)
    if (current()) ctx.runtime.syncErrors.set(dataSource.id, error instanceof Error ? error.message : String(error))
    throw error
  }
}

export async function syncNow(ctx: Ctx, actor: UserRow, dataSourceId: string): Promise<void> {
  requireSysAdmin(ctx, actor)
  await syncDataSource(ctx, dataSourceId)
}

export async function syncAll(ctx: Ctx): Promise<void> {
  for (const { id } of ctx.db.all<{ id: string }>("SELECT id FROM data_sources WHERE integration_id IS NOT NULL ORDER BY coalesce(last_sync, '')")) {
    await syncDataSource(ctx, id).catch((error: Error) => console.error(`hortusd: syncing data source ${id} failed: ${error.message}`))
  }
}
