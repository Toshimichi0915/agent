import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import type { AddressInfo } from "node:net"
import { onTestFinished } from "vitest"

import type { Ctx } from "../src/daemon/context.ts"
import { setResourceEnabled } from "../src/daemon/core/resources.ts"
import type { SessionRow, UserRow } from "../src/daemon/db/rows.ts"
import { settled, startEngine } from "../src/daemon/engine/run.ts"
import type { LlmCall, LlmReply } from "../src/daemon/llm/index.ts"
import type { Vm, VmSpec } from "../src/daemon/vm/vm.ts"
import type { ExecMethods } from "../src/shared/exec.ts"
import type { Session, SessionDetail } from "../src/shared/model.ts"
import { client } from "./client.ts"
import { world } from "./helpers.ts"

type Usage = Partial<Pick<LlmReply, "tokensIn" | "tokensOut" | "usd" | "stopReason">>
type Script = LlmReply | ((call: LlmCall) => LlmReply | Promise<LlmReply>)

let nextCall = 1

export const say = (text: string, usage: Usage = {}): LlmReply => ({
  content: [{ type: "text", text }],
  stopReason: "end_turn",
  tokensIn: 100,
  tokensOut: 10,
  usd: 0.01,
  ...usage,
})

export const use = (...calls: [name: string, input: object][]): LlmReply => ({
  content: calls.map(([name, input]) => ({ type: "tool_use", id: `call_${nextCall++}`, name, input: input as Record<string, unknown> })),
  stopReason: "tool_use",
  tokensIn: 100,
  tokensOut: 10,
  usd: 0.01,
})

export function scriptedLlm(ctx: Ctx, script: Script[]) {
  const calls: LlmCall[] = []
  const state = {
    calls,
    script,
    detector: "CLEAN",
    title: "",
    titles: [] as LlmCall[],
    extractor: "Extracted summary." as string | Error | ((call: LlmCall) => string | LlmReply | Promise<string | LlmReply>),
    extractions: [] as LlmCall[],
    classifier: ["no"] as (string | Error)[],
    review: '{"warnings":[]}',
    safety: [] as LlmCall[],
  }
  ctx.llm = async (call) => {
    if (call.role === "pi_detector") {
      if (call.cacheKey === "hortus:web-extract") {
        state.extractions.push(structuredClone({ ...call, signal: undefined }))
        if (state.extractor instanceof Error) throw state.extractor
        const out = typeof state.extractor === "function" ? await state.extractor(call) : state.extractor
        return typeof out === "string" ? say(out, { usd: 0.002, tokensIn: 50, tokensOut: 20 }) : out
      }
      if (call.cacheKey === "hortus:session-title") {
        state.titles.push(structuredClone({ ...call, signal: undefined }))
        return say(state.title, { usd: 0 })
      }
      return say(state.detector, { usd: 0 })
    }
    if (call.role !== "agent" && call.role !== "subagent_fast") {
      state.safety.push(structuredClone({ ...call, signal: undefined }))
      const review = typeof call.system === "string" && call.system.includes('"warnings"')
      const answer = review ? state.review : state.classifier.length > 1 ? state.classifier.shift()! : state.classifier[0]!
      if (answer instanceof Error) throw answer
      return say(answer, { usd: 0.001, tokensIn: 5, tokensOut: 1 })
    }
    calls.push(structuredClone({ ...call, signal: undefined }))
    const next = script.shift()
    if (!next) throw new Error("the scripted model has nothing left to say")
    return typeof next === "function" ? next(call) : next
  }
  return state
}

export type GuestHandlers = {
  [M in keyof ExecMethods]?: (params: ExecMethods[M]["params"], signal?: AbortSignal) => ExecMethods[M]["result"] | Promise<ExecMethods[M]["result"]>
}
export type Booted = { spec: VmSpec; destroyed: boolean; calls: { method: string; params: unknown }[]; exit(): void }

export function fakeVms(ctx: Ctx, handlers: GuestHandlers = {}) {
  const booted: Booted[] = []
  ctx.bootVm = async (spec) => {
    let exit = () => {}
    const exited = new Promise<void>((resolve) => (exit = resolve))
    const record: Booted = { spec, destroyed: false, calls: [], exit }
    booted.push(record)
    return {
      exited,
      destroy: () => (record.destroyed = true),
      exec: {
        call: async (method: keyof ExecMethods, params: never, signal?: AbortSignal) => {
          record.calls.push({ method, params })
          if (record.destroyed) throw new Error("the VM is gone")
          const handler = handlers[method] as ((params: never, signal?: AbortSignal) => unknown) | undefined
          if (!handler) {
            if (method === "secrets") return { credentials: 0 }
            throw new Error(`no fake for ${method}`)
          }
          return handler(params, signal)
        },
      },
    } as unknown as Vm
  }
  return booted
}

export function engineWorld(script: Script[] = [], handlers: GuestHandlers = {}) {
  const w = world()
  const { ctx } = w
  const llm = scriptedLlm(ctx, script)
  const vms = fakeVms(ctx, handlers)
  const stop = startEngine(ctx)
  onTestFinished(stop)
  const api = client(ctx, w.alice)
  const row = (id: string) => ctx.db.get<SessionRow>("SELECT * FROM sessions WHERE id = ?", id)!
  const detail = (id: string) => api.json<SessionDetail>("GET", `/api/sessions/${id}`)
  const events = async (id: string) => (await detail(id)).events.map((e) => ({ kind: e.kind, ...e.payload }))
  const start = async (body: object, as: UserRow = w.alice, workspaceId = w.teamWs): Promise<string> => {
    const { id } = await client(ctx, as).json<{ id: string }>("POST", `/api/workspaces/${workspaceId}/sessions`, body)
    await settled(ctx)
    return id
  }
  const send = async (id: string, text: string) => {
    await api.json("POST", `/api/sessions/${id}/messages`, { text })
    await settled(ctx)
  }
  const pending = (id: string) =>
    ctx.db.get<{ id: string; kind: string; payload: string }>("SELECT * FROM approvals WHERE session_id = ? AND status = 'pending'", id)
  const decide = async (id: string, body: object, as: UserRow = w.alice) => {
    await client(ctx, as).json("POST", `/api/approvals/${pending(id)!.id}/decide`, body)
    await settled(ctx)
  }
  const enable = (kind: "credential" | "mcp_server" | "data_source", resourceId: string, workspaceId = w.teamWs) =>
    setResourceEnabled(ctx, w.alice, workspaceId, kind, resourceId, true)
  return { ...w, llm, vms, stop, api, row, detail, events, start, send, pending, decide, enable, idle: () => settled(ctx) }
}

export async function serve(ctx: Ctx, handler: (req: IncomingMessage, res: ServerResponse) => unknown) {
  const server = createServer((req, res) => void handler(req, res))
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  onTestFinished(() => {
    server.closeAllConnections()
    server.close()
  })
  const { port } = server.address() as AddressInfo
  ctx.runtime.egressOverrides = { route: () => ({ host: "127.0.0.1", port }) }
}

export const toolNames = (call: LlmCall) => (call.tools ?? []).map((tool) => (tool as { name: string }).name)

export const PLAN = [
  "## Summary",
  "Fix the bug.",
  "## Actions",
  "- edit a.ts",
  "## Declassified Facts",
  "none",
  "## Requested Credentials & MCP Servers",
  "none",
].join("\n")

export const view = (sessions: Session[], id: string) => sessions.find((s) => s.id === id)!
