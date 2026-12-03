import Database from "better-sqlite3"
import { chmodSync, readFileSync } from "node:fs"

const SCHEMA_VERSION = 10
const schemaSql = readFileSync(new URL("./schema.sql", import.meta.url), "utf8")

type Param = string | number | bigint | Buffer | null

export const fold = (text: string) => text.replaceAll("\u0130", "i").toLowerCase().replaceAll("ς", "σ")

const CASED_END = 0x20000
let foldedFrom: Map<string, string[]> | undefined

export function sameFold(ch: string): string[] {
  if (!foldedFrom) {
    foldedFrom = new Map()
    for (let code = 0x80; code < CASED_END; code++) {
      if (code >= 0xd800 && code <= 0xdfff) continue
      const other = String.fromCodePoint(code)
      const folded = fold(other)
      if (folded !== other) foldedFrom.set(folded, [...(foldedFrom.get(folded) ?? []), other])
    }
  }
  return [fold(ch), ...(foldedFrom.get(fold(ch)) ?? [])]
}

export class Db {
  readonly raw: Database.Database
  private depth = 0
  private afterCommit: (() => void)[] = []
  onCommit: () => void = () => {}

  constructor(path: string) {
    this.raw = new Database(path)
    this.raw.pragma("journal_mode = WAL")
    this.raw.pragma("synchronous = FULL")
    this.raw.pragma("foreign_keys = ON")
    this.raw.function("fold", { deterministic: true }, (text: unknown) => (typeof text === "string" ? fold(text) : text))
    const version = this.raw.pragma("user_version", { simple: true }) as number
    const tables = (this.raw.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'").get() as { n: number }).n
    if (version === 0 && tables === 0) {
      this.raw.exec(`BEGIN IMMEDIATE; ${schemaSql}; PRAGMA user_version = ${SCHEMA_VERSION}; COMMIT;`)
    } else if (version !== SCHEMA_VERSION) {
      this.raw.close()
      throw new Error(
        `${path} was created by an incompatible hortus version (schema ${version}, expected ${SCHEMA_VERSION}). ` +
          "Move it away or point HORTUS_HOME at a fresh directory.",
      )
    }
    if (path !== ":memory:") chmodSync(path, 0o600)
  }

  get<T>(sql: string, ...params: Param[]): T | undefined {
    return this.raw.prepare(sql).get(...params) as T | undefined
  }

  all<T>(sql: string, ...params: Param[]): T[] {
    return this.raw.prepare(sql).all(...params) as T[]
  }

  run(sql: string, ...params: Param[]): Database.RunResult {
    return this.raw.prepare(sql).run(...params)
  }

  tx<T>(fn: () => T): T {
    if (this.depth > 0) return fn()
    this.depth++
    this.raw.exec("BEGIN IMMEDIATE")
    let result: T
    try {
      result = fn()
      this.raw.exec("COMMIT")
    } catch (e) {
      this.afterCommit = []
      if (this.raw.inTransaction) this.raw.exec("ROLLBACK")
      throw e
    } finally {
      this.depth--
    }
    const effects = this.afterCommit
    this.afterCommit = []
    for (const effect of effects) {
      try {
        effect()
      } catch (e) {
        console.error("post-commit effect failed", e)
      }
    }
    this.onCommit()
    return result
  }

  after(effect: () => void): void {
    if (this.depth > 0) this.afterCommit.push(effect)
    else effect()
  }

  close(): void {
    this.raw.close()
  }
}

export const json = <T>(text: string): T => JSON.parse(text) as T
