import * as React from "react"

import { request, type Failure, type Result } from "@/lib/api"
import { useStore } from "@/lib/store"

type Read<T> = (res: Response) => Promise<T>

async function load<T>(path: string, read: Read<T> | undefined): Promise<Result<T>> {
  const r = await request("GET", path)
  if (!r.ok) return r
  try {
    return { ok: true, value: read ? await read(r.value) : ((await r.value.json()) as T) }
  } catch {
    return { ok: false, error: "The server's answer could not be read. Try again." }
  }
}

export function useRemote<T>(
  path: string | null,
  options: { live?: boolean; read?: Read<T> } = {},
): { data: T | undefined; failure: Failure | undefined; loading: boolean; reload: () => void } {
  const { live = true, read } = options
  const snapshot = useStore((s) => s.snapshot)
  const revision = live ? snapshot : null
  const [manual, reload] = React.useReducer((n: number) => n + 1, 0)
  const [state, setState] = React.useState<{ path: string; result: Result<T> } | null>(null)
  const [loading, setLoading] = React.useState(false)
  React.useEffect(() => {
    if (path === null) return
    let current = true
    setLoading(true)
    void load(path, read).then((result) => {
      if (!current) return
      setState({ path, result })
      setLoading(false)
    })
    return () => {
      current = false
    }
  }, [path, read, revision, manual])
  const result = state?.path === path ? state.result : undefined
  return { data: result?.ok ? result.value : undefined, failure: result?.ok === false ? result : undefined, loading, reload }
}
