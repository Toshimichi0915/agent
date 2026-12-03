import type { ApiErrorBody } from "./types"

export type Failure = { ok: false; error: string; code?: string; details?: unknown }
export type Result<T = unknown> = { ok: true; value: T } | Failure

let signedOut = () => {}
export function onUnauthorized(handler: () => void) {
  signedOut = handler
}

export const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/")

export async function request(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<Result<Response>> {
  const form = body instanceof FormData
  let res: Response
  try {
    res = await fetch(path, {
      method,
      credentials: "same-origin",
      headers: form ? { "X-Hortus": "1" } : { "X-Hortus": "1", "Content-Type": "application/json" },
      body: form ? body : body === undefined ? undefined : JSON.stringify(body),
      signal,
    })
  } catch {
    return { ok: false, error: "Can't reach the hortus server. Check your connection and try again." }
  }
  if (res.ok) return { ok: true, value: res }
  if (res.status === 401) signedOut()
  const error = ((await res.json().catch(() => null)) as ApiErrorBody | null)?.error
  return { ok: false, code: error?.code, details: error?.details, error: error?.message ?? `The server answered with an error (HTTP ${res.status}).` }
}

export async function api<T = unknown>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<Result<T>> {
  const r = await request(method, path, body, signal)
  return r.ok ? { ok: true, value: (await r.value.json().catch(() => null)) as T } : r
}
