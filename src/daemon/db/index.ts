import { chmodSync, existsSync, readdirSync, readFileSync } from "node:fs"
import Database from "better-sqlite3"

export const OLDEST_SCHEMA_VERSION = 13
const schemaSql = readFileSync(new URL("./schema.sql", import.meta.url), "utf8")

export type Migration = { version: number; file: string; sql: string }

export function loadMigrations(dir = new URL("./migrations/", import.meta.url)): Migration[] {
  const files = existsSync(dir)
    ? readdirSync(dir)
        .filter((file) => file.endsWith(".sql"))
        .sort()
    : []
  return files.map((file, i) => {
    const version = OLDEST_SCHEMA_VERSION + i + 1
    if (Number(/^(\d{4})-[a-z0-9-]+\.sql$/.exec(file)?.[1]) !== version) {
      throw new Error(
        `Rename the migration ${file} to ${String(version).padStart(4, "0")}-<what-it-changes>.sql: migrations are numbered one after another from ${OLDEST_SCHEMA_VERSION + 1}, and their names use only lowercase letters, digits and hyphens.`,
      )
    }
    return { version, file, sql: readFileSync(new URL(file, dir), "utf8") }
  })
}

const shippedMigrations = loadMigrations()

function prepareSchema(raw: Database.Database, path: string, migrations: Migration[]): void {
  const latest = migrations.at(-1)?.version ?? OLDEST_SCHEMA_VERSION
  const version = raw.pragma("user_version", { simple: true }) as number
  if (version === latest) return
  const empty = !raw.prepare("SELECT 1 FROM sqlite_master").get()
  if (version === 0 && empty) {
    raw.exec(schemaSql)
  } else if (version === 0) {
    throw new Error(`${path} is not a hortus database. Move it away, or point HORTUS_HOME at another directory.`)
  } else if (version > latest) {
    throw new Error(
      `${path} was last used by a newer hortus (schema ${version}; this hortus reads up to ${latest}). ` +
        "Install that newer hortus again, or restore a copy of the database made before it was upgraded.",
    )
  } else if (version < OLDEST_SCHEMA_VERSION) {
    throw new Error(
      `${path} has schema ${version}, which this hortus version cannot upgrade (it upgrades schema ${OLDEST_SCHEMA_VERSION} and later). ` +
        "Move it away or point HORTUS_HOME at a fresh directory.",
    )
  } else {
    upgrade(raw, path, version, migrations)
  }
  raw.pragma(`user_version = ${latest}`)
}

function upgrade(raw: Database.Database, path: string, version: number, migrations: Migration[]): void {
  const failed = (reason: string, cause?: unknown) =>
    new Error(
      `Upgrading ${path} failed ${reason}. ` +
        (raw.inTransaction
          ? `The database was left at schema ${version}; keep running the previous hortus version and report this problem.`
          : "The database may be partly upgraded; restore it from a backup, keep running the previous hortus version and report this problem."),
      { cause },
    )
  for (const migration of migrations.filter((m) => m.version > version)) {
    try {
      raw.exec(migration.sql)
    } catch (e) {
      throw failed(`in ${migration.file}: ${(e as Error).message}`, e)
    }
    if (!raw.inTransaction) throw failed(`because ${migration.file} ends the upgrade's transaction itself with COMMIT, END or ROLLBACK`)
  }
  let broken: { table: string }[]
  try {
    broken = raw.pragma("foreign_key_check") as { table: string }[]
  } catch (e) {
    throw failed(`while checking foreign keys: ${(e as Error).message}`, e)
  }
  const tables = [...new Set(broken.map((row) => row.table))]
  if (tables.length > 0) throw failed(`because it would leave rows in ${tables.join(", ")} pointing at rows that no longer exist`)
}

type Param = string | number | bigint | Buffer | null

export const fold = (text: string) => text.replaceAll("\u0130", "i").toLowerCase().replaceAll("ς", "σ")
export const nfkcFold = (text: string) => fold(text.normalize("NFKC"))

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

  constructor(path: string, migrations = shippedMigrations) {
    this.raw = new Database(path)
    try {
      if ((this.raw.pragma("user_version", { simple: true }) as number) === 0 && !this.raw.prepare("SELECT 1 FROM sqlite_master").get()) {
        this.raw.pragma("auto_vacuum = INCREMENTAL")
      }
      this.raw.pragma("journal_mode = WAL")
      this.raw.pragma("synchronous = FULL")
      this.raw.function("fold", { deterministic: true }, (text: unknown) => (typeof text === "string" ? fold(text) : text))
      this.raw.function("nfkc_fold", { deterministic: true }, (text: unknown) => (typeof text === "string" ? nfkcFold(text) : text))
      this.raw.pragma("foreign_keys = OFF")
      this.raw.transaction(() => prepareSchema(this.raw, path, migrations)).immediate()
      this.raw.pragma("foreign_keys = ON")
    } catch (e) {
      this.raw.close()
      throw e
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
