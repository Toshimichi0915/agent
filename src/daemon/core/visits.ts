import type { Prelude } from "../relay/frames.ts"

export type Visit = Prelude

const visits = new WeakMap<object, Visit>()

export function markVisit(socket: object, visit: Visit): void {
  visits.set(socket, visit)
}

export const visitOf = (socket: object | undefined): Visit | undefined => socket && visits.get(socket)
