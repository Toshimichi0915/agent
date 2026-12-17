const BACKOFF_MS = [1000, 2000, 4000, 8000, 16000, 30000]
const STABLE_MS = 60_000
const CRASH_WINDOW_MS = 5 * 60_000
const CRASH_LOOP = 5
const LOG_BYTES_PER_S = 256 * 1024

type LogStream = "out" | "err"

export function limitedLog(emit: (stream: LogStream, text: string) => void): (stream: LogStream, text: string) => void {
  let budget = LOG_BYTES_PER_S
  let refilled = Date.now()
  let dropped = 0
  return (stream, text) => {
    const now = Date.now()
    const bytes = Buffer.byteLength(text)
    budget = Math.min(LOG_BYTES_PER_S, budget + ((now - refilled) / 1000) * LOG_BYTES_PER_S)
    refilled = now
    if (bytes > budget) {
      dropped += bytes
      return
    }
    budget -= bytes
    if (dropped) {
      emit("err", `[... ${dropped} bytes dropped ...]\n`)
      dropped = 0
    }
    emit(stream, text)
  }
}

export function crashTracker(backoffMs = BACKOFF_MS) {
  let crashes: number[] = []
  return {
    reset: () => void (crashes = []),
    retryIn(startedAt: number): number | null {
      const now = Date.now()
      if (now - startedAt >= STABLE_MS) crashes = []
      crashes = [...crashes.filter((at) => now - at < CRASH_WINDOW_MS), now]
      return crashes.length >= CRASH_LOOP ? null : backoffMs[Math.min(crashes.length - 1, backoffMs.length - 1)]!
    },
  }
}
