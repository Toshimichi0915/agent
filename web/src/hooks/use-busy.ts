import * as React from "react"

export function useBusy() {
  const [busy, setBusy] = React.useState(false)
  const lock = React.useRef(false)
  const run = React.useCallback(async (task: () => Promise<unknown>) => {
    if (lock.current) return
    lock.current = true
    setBusy(true)
    try {
      await task()
    } finally {
      lock.current = false
      setBusy(false)
    }
  }, [])
  return [busy, run] as const
}
