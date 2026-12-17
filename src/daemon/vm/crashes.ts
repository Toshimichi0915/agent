const CRASH_WINDOW_MS = 10 * 60_000
const STABLE_MS = 5 * 60_000
const MAX_CRASHES = 5

export function retryAfterCrash(state: { since: number; crashes: number[] }): number | null {
  const now = Date.now()
  if (now - state.since >= STABLE_MS) state.crashes = []
  state.crashes = [...state.crashes.filter((at) => now - at < CRASH_WINDOW_MS), now]
  return state.crashes.length >= MAX_CRASHES ? null : Math.min(30_000, 2000 * 2 ** (state.crashes.length - 1))
}
