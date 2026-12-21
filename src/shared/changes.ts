const sortedByKey = (_key: string, value: unknown) =>
  value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).toSorted(([a], [b]) => (a < b ? -1 : 1))) : value

const canonical = (value: unknown): string =>
  Array.isArray(value) ? JSON.stringify(value.map(canonical).toSorted()) : (JSON.stringify(value, sortedByKey) ?? "null")

export const differs = (a: unknown, b: unknown) => canonical(a) !== canonical(b)

export const pick = <S extends object, K extends keyof S>(from: S, keys: K[]) => Object.fromEntries(keys.map((key) => [key, from[key]])) as Pick<S, K>

export function proposedSettings<S extends object>(current: S, proposal: Partial<S> & { target?: { before?: S } }): S {
  const keys = (Object.keys(current) as (keyof S)[]).filter((key) => key in proposal)
  const before = proposal.target?.before
  return { ...current, ...pick(proposal, before ? keys.filter((key) => differs(before[key], proposal[key])) : keys) }
}

export const changedKeys = <T extends object>(before: T, after: T): (keyof T)[] =>
  (Object.keys(after) as (keyof T)[]).filter((key) => differs(before[key], after[key]))
