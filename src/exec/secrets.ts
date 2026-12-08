import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

import type { GuestSecrets } from "../shared/exec.ts"

type Cookie = { name: string; domain: string; path: string }
type Origin = { origin: string; localStorage: { name: string; value: string }[] }
type StorageState = { cookies?: Cookie[]; origins?: Origin[] }

const SAFE_ID = /^[A-Za-z0-9_-]+$/

export function safeId(id: string, what: string): string {
  if (!SAFE_ID.test(id)) throw new Error(`"${id}" is not a valid ${what}.`)
  return id
}

export function replaceFile(path: string, content: string): void {
  writeFileSync(`${path}.tmp`, content, { mode: 0o400 })
  renameSync(`${path}.tmp`, path)
}

function syncDir(dir: string, files: Record<string, unknown>): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  for (const id of Object.keys(files)) safeId(id, "credential id")
  for (const name of readdirSync(dir)) if (!(name.replace(/\.json$/, "") in files)) rmSync(join(dir, name), { force: true })
  for (const [id, content] of Object.entries(files)) replaceFile(join(dir, `${id}.json`), JSON.stringify(content))
}

const inOrder = <T>(dir: string): T[] =>
  readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => JSON.parse(readFileSync(join(dir, name), "utf8")) as T)

export function mergeStorage(states: StorageState[]): { cookies: Cookie[]; origins: Origin[] } {
  const cookies = new Map<string, Cookie>()
  const origins = new Map<string, Map<string, { name: string; value: string }>>()
  for (const state of states) {
    for (const cookie of state.cookies ?? []) cookies.set(JSON.stringify([cookie.domain, cookie.path, cookie.name]), cookie)
    for (const origin of state.origins ?? []) {
      const items = origins.get(origin.origin) ?? new Map<string, { name: string; value: string }>()
      for (const item of origin.localStorage) items.set(item.name, item)
      origins.set(origin.origin, items)
    }
  }
  return { cookies: [...cookies.values()], origins: [...origins].map(([origin, items]) => ({ origin, localStorage: [...items.values()] })) }
}

export function createSecrets(dir: string, storageChanged: () => void = () => {}) {
  return {
    storageStatePath: join(dir, "storageState.json"),
    sync(secrets: GuestSecrets): { credentials: number } {
      syncDir(join(dir, "env"), secrets.env)
      syncDir(join(dir, "storage"), secrets.storage)
      replaceFile(join(dir, "storageState.json"), JSON.stringify(mergeStorage(inOrder<StorageState>(join(dir, "storage")))))
      storageChanged()
      return { credentials: Object.keys(secrets.env).length + Object.keys(secrets.storage).length }
    },
    env(): Record<string, string> {
      let vars: Record<string, string>
      try {
        vars = Object.fromEntries(
          inOrder<{ key: string; value: string }[]>(join(dir, "env")).flatMap((entries) => entries.map((entry) => [entry.key, entry.value])),
        )
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}
        throw error
      }
      return readdirSync(join(dir, "storage")).some((name) => name.endsWith(".json")) ? { ...vars, HORTUS_STORAGE_STATE: join(dir, "storageState.json") } : vars
    },
  }
}
