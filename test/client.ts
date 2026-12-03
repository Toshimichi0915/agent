import type { Ctx } from "../src/daemon/context.ts"
import { createConsoleSession } from "../src/daemon/core/auth.ts"
import type { UserRow } from "../src/daemon/db/rows.ts"
import { createApp } from "../src/daemon/http/app.ts"

export const ORIGIN = "http://localhost:7443"

export function client(ctx: Ctx, as?: UserRow) {
  const app = createApp(ctx)
  let cookie = as ? `hortus=${createConsoleSession(ctx, as.id, { address: "test", device: "test" })}` : ""
  async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await app.request(path, {
      method,
      headers: { origin: ORIGIN, host: "localhost:7443", "x-hortus": "1", "content-type": "application/json", cookie, ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    const set = res.headers.get("set-cookie")
    if (set) cookie = set.split(";")[0]!
    return res
  }
  return Object.assign(call, {
    json: async <T = any>(method: string, path: string, body?: unknown): Promise<T> => {
      const res = await call(method, path, body)
      const data = (await res.json()) as T
      if (!res.ok) throw Object.assign(new Error(JSON.stringify(data)), { status: res.status, body: data })
      return data
    },
    token: () => cookie.split("=")[1]!,
    raw: (path: string, init: RequestInit) => app.request(path, { ...init, headers: { ...(init.headers as Record<string, string>), cookie } }),
  })
}

export async function status(promise: Promise<unknown>): Promise<number> {
  return promise.then(
    () => 200,
    (e: { status?: number }) => e.status ?? 0,
  )
}
