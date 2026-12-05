import { Ajv2020 } from "ajv/dist/2020.js"

import type { Ctx } from "../context.ts"
import { recordAccess, sessionAuthorized } from "../core/access.ts"
import { usable } from "../core/acl.ts"
import { dispatcherFor } from "../core/egress.ts"
import { mcpHeaders } from "../core/resources.ts"
import { getSession } from "../core/sessions.ts"
import { json } from "../db/index.ts"
import type { McpServerRow, SessionRow, WorkspaceRow } from "../db/rows.ts"
import type { McpBinding } from "../runtime.ts"
import { connectMcp, type McpConnection } from "./mcp.ts"
import { hideSecretsOf } from "./scrub.ts"
import { untrusted, type Tool } from "./tools.ts"
import { contextWindow, estimateTokens } from "./transcript.ts"

const TOOLS_SHARE = 0.3
const schemas = new Ajv2020({ strict: false })

function validSchema(schema: object): boolean {
  try {
    return schemas.validateSchema({ ...schema, $schema: undefined }) === true
  } catch {
    return false
  }
}

type Binding = McpBinding & { connection: McpConnection }

function binding(ctx: Ctx, session: SessionRow, w: WorkspaceRow, row: McpServerRow): McpConnection {
  let bound = ctx.runtime.sessionMcp.get(session.id)
  if (!bound) {
    const servers = new Map<string, McpBinding>()
    bound = { servers, close: () => servers.forEach((entry) => entry.connection.close()) }
    ctx.runtime.sessionMcp.set(session.id, bound)
  }
  const signature = `${row.updated}|${row.url}`
  const current = bound.servers!.get(row.id) as Binding | undefined
  if (current?.signature === signature) return current.connection
  current?.connection.close()
  const headers = mcpHeaders(ctx, row)
  hideSecretsOf(ctx, session.id, [row.id])
  const connection = connectMcp({
    url: row.url,
    headers: Object.fromEntries(headers.map((header) => [header.name, header.value])),
    dispatcher: dispatcherFor(ctx, { allow: "workspace", workspaceId: w.id }),
  })
  bound.servers!.set(row.id, { signature, connection })
  return connection
}

export function bindConnectors(ctx: Ctx, session: SessionRow, w: WorkspaceRow): void {
  const bound = ctx.runtime.sessionMcp.get(session.id)
  const approved = json<string[]>(session.approved_mcp_server_ids)
  for (const [id, entry] of bound?.servers ?? []) {
    if (approved.includes(id)) continue
    entry.connection.close()
    bound!.servers!.delete(id)
  }
  for (const id of approved) {
    const row = ctx.db.get<McpServerRow>("SELECT * FROM mcp_servers WHERE id = ?", id)
    if (row) binding(ctx, session, w, row)
  }
}

const TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/

export async function connectorTools(ctx: Ctx, session: SessionRow, w: WorkspaceRow, signal: AbortSignal): Promise<{ tools: Tool[]; problems: string[] }> {
  const tools: Tool[] = []
  const problems: string[] = []
  const names = new Set<string>()
  let room = TOOLS_SHARE * contextWindow(ctx, w.id)
  bindConnectors(ctx, session, w)
  for (const id of json<string[]>(session.approved_mcp_server_ids)) {
    const row = ctx.db.get<McpServerRow>("SELECT * FROM mcp_servers WHERE id = ?", id)
    if (!row) continue
    try {
      const offered = await binding(ctx, session, w, row).listTools(signal)
      recordAccess(ctx, session.id, { kind: "mcp", ref: id, confidentiality: row.confidentiality, integrity: row.integrity, piFlagged: false })
      const left = new Set<string>()
      for (const remote of offered) {
        const name = `mcp__${row.name}__${remote.name.replace(/[^a-zA-Z0-9_-]/g, "_")}`
        const size = estimateTokens([name, remote.description, remote.inputSchema])
        const reason = !TOOL_NAME.test(name)
          ? "a tool whose name is too long to use here; that tool is not available."
          : names.has(name)
            ? "a tool whose name clashes with another tool; the duplicate is not available."
            : !validSchema(remote.inputSchema)
              ? "a tool whose input description is not valid; that tool is not available."
              : size > room
                ? "more tools than fit in the model's context; some of them are not available."
                : null
        if (reason) {
          left.add(reason)
          continue
        }
        room -= size
        names.add(name)
        tools.push({
          name,
          description: remote.description,
          inputSchema: remote.inputSchema,
          async run(args, call) {
            const live = getSession(ctx, session.id)
            const server = ctx.db.get<McpServerRow>("SELECT * FROM mcp_servers WHERE id = ?", id)
            const workspace = live && sessionAuthorized(ctx, live)
            if (!live || !workspace || !server || !json<string[]>(live.approved_mcp_server_ids).includes(id) || !usable(ctx, workspace, "mcp_server", id)) {
              return { text: `Connector "${row.name}" is no longer available to this session.`, isError: true }
            }
            const result = await binding(ctx, live, workspace, server)
              .callTool(remote.name, (args ?? {}) as Record<string, unknown>, call.signal)
              .catch((error: Error) => {
                if (call.signal.aborted) throw error
                return { text: error.message || "The connector failed.", isError: true }
              })
            const text = await untrusted(
              call,
              { kind: "mcp", ref: id, confidentiality: server.confidentiality, integrity: server.integrity },
              `connector ${server.name}`,
              result.text,
            )
            return { text, isError: result.isError }
          },
        })
      }
      for (const reason of left) problems.push(`Connector "${row.name}" offers ${reason}`)
    } catch (error) {
      if (signal.aborted) throw error
      console.error(`hortusd: connector ${row.name} could not be reached for session ${session.id}`, error)
      const status = /\(HTTP \d{3}\)/.exec((error as Error).message)?.[0] ?? ""
      problems.push(`Connector "${row.name}" could not be reached${status && ` ${status}`}, so its tools are not available right now.`)
    }
  }
  return { tools, problems }
}
