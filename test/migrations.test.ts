import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import Database from "better-sqlite3"
import { afterEach, expect, test } from "vitest"

import { Db, loadMigrations, OLDEST_SCHEMA_VERSION, type Migration } from "../src/daemon/db/index.ts"

const oldestSchema = readFileSync(new URL(`./fixtures/schema-${OLDEST_SCHEMA_VERSION}.sql`, import.meta.url), "utf8")
const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function tempDir(): string {
  mkdirSync(join(process.cwd(), ".tmp"), { recursive: true })
  const dir = mkdtempSync(join(process.cwd(), ".tmp", "migrations-"))
  dirs.push(dir)
  return dir
}

function oldestDatabase(fill: (db: Database.Database) => void = () => {}): string {
  const path = join(tempDir(), "db.sqlite")
  const db = new Database(path)
  db.exec(oldestSchema)
  db.pragma(`user_version = ${OLDEST_SCHEMA_VERSION}`)
  fill(db)
  db.close()
  return path
}

const withUser = (db: Database.Database) => {
  db.prepare("INSERT INTO users (id, username, role, created) VALUES ('u1', 'alice', 'member', '')").run()
  db.prepare("INSERT INTO passkeys (id, user_id, public_key, counter, created) VALUES ('p1', 'u1', 'key', 0, '')").run()
}

const step = (n: number, sql: string): Migration => ({ version: OLDEST_SCHEMA_VERSION + n, file: `step-${n}.sql`, sql })

function inspect<T>(path: string, read: (db: Database.Database) => T): T {
  const db = new Database(path, { readonly: true })
  try {
    return read(db)
  } finally {
    db.close()
  }
}

const sqlTokens = /'(?:[^']|'')*'|"((?:[^"]|"")*)"|--[^\n]*|\/\*[\s\S]*?\*\/|\w+|\S/g

const schemaOf = (path: string) =>
  inspect(path, (db) =>
    (
      db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type, name").all() as {
        type: string
        name: string
        tbl_name: string
        sql: string
      }[]
    ).map((row) => ({
      ...row,
      sql: [...row.sql.matchAll(sqlTokens)]
        .filter(([token]) => !token.startsWith("--") && !token.startsWith("/*"))
        .map(([token, quoted]) => quoted ?? token)
        .join(" "),
    })),
  )

const versionOf = (path: string) => inspect(path, (db) => db.pragma("user_version", { simple: true }))

function rebuildUsers(change: (sql: string) => string = (sql) => sql): string {
  const sql = inspect(oldestDatabase(), (db) => (db.prepare("SELECT sql FROM sqlite_master WHERE name = 'users'").get() as { sql: string }).sql)
  return `${change(sql).replace("CREATE TABLE users", "CREATE TABLE users_new")};
    INSERT INTO users_new SELECT * FROM users;
    DROP TABLE users;
    ALTER TABLE users_new RENAME TO users;`
}

test("upgrading a database from the oldest supported schema gives exactly the schema a new database gets", () => {
  const upgraded = oldestDatabase()
  new Db(upgraded).close()
  const fresh = join(tempDir(), "db.sqlite")
  new Db(fresh).close()
  expect(versionOf(upgraded)).toBe(versionOf(fresh))
  expect(schemaOf(upgraded)).toEqual(schemaOf(fresh))
})

test("schedules that shared a name in a workspace keep the first name, and the others get their id added", () => {
  const path = oldestDatabase((db) => {
    db.prepare("INSERT INTO workspaces (id, name, owner_kind, owner_id, fs_path, created) VALUES ('w1', 'team', 'user', 'u1', '/w1', '')").run()
    for (const id of ["sch_a", "sch_b"]) {
      db.prepare(
        `INSERT INTO schedules (id, workspace_id, name, mode, prompt, rrule, dtstart, tzid, next_fire_at, created)
         VALUES (?, 'w1', 'nightly', 'plan', 'Report.', 'FREQ=DAILY', '2026-01-01T00:00:00', 'UTC', '2026-01-02T00:00:00Z', '')`,
      ).run(id)
    }
  })
  const db = new Db(path)
  expect(db.all("SELECT id, name, check_kind, revision FROM schedules ORDER BY id")).toEqual([
    { id: "sch_a", name: "nightly", check_kind: "none", revision: 1 },
    { id: "sch_b", name: "nightly (sch_b)", check_kind: "none", revision: 1 },
  ])
  db.close()
})

test("a long schedule name that had to be renamed still fits the 64-character limit", () => {
  const name = "n".repeat(64)
  const path = oldestDatabase((db) => {
    db.prepare("INSERT INTO workspaces (id, name, owner_kind, owner_id, fs_path, created) VALUES ('w1', 'team', 'user', 'u1', '/w1', '')").run()
    for (const id of ["sch_a", "sch_b"]) {
      db.prepare(
        `INSERT INTO schedules (id, workspace_id, name, mode, prompt, rrule, dtstart, tzid, next_fire_at, created)
         VALUES (?, 'w1', ?, 'plan', 'Report.', 'FREQ=DAILY', '2026-01-01T00:00:00', 'UTC', '2026-01-02T00:00:00Z', '')`,
      ).run(id, name)
    }
  })
  const db = new Db(path)
  const renamed = db.get<{ name: string }>("SELECT name FROM schedules WHERE id = 'sch_b'")!.name
  expect(renamed).toMatch(/^n+ \(sch_b\)$/)
  expect(renamed.length).toBeLessThanOrEqual(64)
  db.close()
})

test("an upgrade runs, in order, only the migrations newer than the database and keeps its rows", () => {
  const path = oldestDatabase(withUser)
  const addColumn = step(1, "ALTER TABLE users ADD COLUMN nickname TEXT")
  const fillColumn = step(2, "UPDATE users SET nickname = username || '!'")
  new Db(path, [addColumn]).close()
  expect(versionOf(path)).toBe(OLDEST_SCHEMA_VERSION + 1)
  const db = new Db(path, [addColumn, fillColumn])
  expect(db.get("SELECT nickname FROM users WHERE id = 'u1'")).toEqual({ nickname: "alice!" })
  db.close()
  expect(versionOf(path)).toBe(OLDEST_SCHEMA_VERSION + 2)
})

test("upgrading drops turn limits but keeps workspaces, their settings and their sessions", () => {
  const path = oldestDatabase((db) => {
    withUser(db)
    db.exec(`INSERT INTO workspaces (id, name, owner_kind, owner_id, fs_path, max_daily_usd, daily_usd, default_session_usd, default_max_turns, created)
      VALUES ('w1', 'alice-ws', 'user', 'u1', '/ws/w1', 30, 12, 4, 80, '')`)
    db.exec(`INSERT INTO sessions (id, workspace_id, initiator_user_id, entry_mode, mode, status, title, budget_usd, usage_usd, turns, max_turns, created, updated)
      VALUES ('s1', 'w1', 'u1', 'plan', 'plan', 'waiting', 'hello', 4, 1.5, 7, 80, '', '')`)
  })
  const db = new Db(path)
  expect(db.get("SELECT * FROM workspaces WHERE id = 'w1'")).toMatchObject({ name: "alice-ws", max_daily_usd: 30, daily_usd: 12, default_session_usd: 4 })
  expect(db.get("SELECT * FROM workspaces WHERE id = 'w1'")).not.toHaveProperty("default_max_turns")
  const session = db.get<Record<string, unknown>>("SELECT * FROM sessions WHERE id = 's1'")!
  expect(session).toMatchObject({ workspace_id: "w1", budget_usd: 4, usage_usd: 1.5 })
  expect(session).not.toHaveProperty("turns")
  expect(session).not.toHaveProperty("max_turns")
  db.close()
})

test("a migration can rebuild a table to change a CHECK constraint, and rows that point at the table survive", () => {
  const path = oldestDatabase(withUser)
  const db = new Db(path, [
    step(
      1,
      rebuildUsers((sql) => sql.replace("'system_admin', 'member'", "'system_admin', 'member', 'guest'")),
    ),
  ])
  expect(db.get("SELECT user_id FROM passkeys WHERE id = 'p1'")).toEqual({ user_id: "u1" })
  db.run("INSERT INTO users (id, username, role, created) VALUES ('u2', 'bob', 'guest', '')")
  expect(() => db.run("INSERT INTO passkeys (id, user_id, public_key, counter, created) VALUES ('p2', 'nobody', 'key', 0, '')")).toThrow(/FOREIGN KEY/)
  db.run("DELETE FROM users WHERE id = 'u1'")
  expect(db.get("SELECT id FROM passkeys WHERE id = 'p1'")).toBeUndefined()
  db.close()
})

test("the schema comparison ignores the formatting SQLite changes when a migration rebuilds a table or adds a column", () => {
  const before = schemaOf(oldestDatabase())
  const path = oldestDatabase()
  new Db(path, [step(1, `${rebuildUsers()} ALTER TABLE passkeys DROP COLUMN last_use; ALTER TABLE passkeys ADD COLUMN last_use TEXT;`)]).close()
  expect(inspect(path, (db) => db.prepare("SELECT sql FROM sqlite_master WHERE name = 'users'").get())).toEqual({
    sql: expect.stringMatching(/^CREATE TABLE "users"/),
  })
  expect(schemaOf(path)).toEqual(before)
})

test("a failed migration leaves the database exactly as it was", () => {
  const path = oldestDatabase(withUser)
  expect(() => new Db(path, [step(1, "ALTER TABLE users ADD COLUMN nickname TEXT"), step(2, "DELETE FROM passkeys; SELECT nonsense FROM nowhere")])).toThrow(
    new RegExp(`failed in step-2\\.sql: no such table: nowhere\\. The database was left at schema ${OLDEST_SCHEMA_VERSION};`),
  )
  expect(versionOf(path)).toBe(OLDEST_SCHEMA_VERSION)
  expect(inspect(path, (db) => db.prepare("SELECT name FROM pragma_table_info('users') WHERE name = 'nickname'").get())).toBeUndefined()
  expect(inspect(path, (db) => db.prepare("SELECT id FROM passkeys").all())).toEqual([{ id: "p1" }])
})

test("an upgrade that would leave rows pointing at deleted rows is refused", () => {
  const path = oldestDatabase(withUser)
  expect(() => new Db(path, [step(1, "DELETE FROM users")])).toThrow(/would leave rows in passkeys pointing at rows that no longer exist/)
  expect(inspect(path, (db) => db.prepare("SELECT id FROM users").all())).toEqual([{ id: "u1" }])
})

test("a database newer than this hortus, older than it can upgrade, or not made by hortus is refused and left untouched", () => {
  const newer = oldestDatabase(withUser)
  const raise = (path: string, version: number) => {
    const db = new Database(path)
    db.pragma(`user_version = ${version}`)
    db.close()
  }
  raise(newer, OLDEST_SCHEMA_VERSION + 2)
  expect(() => new Db(newer, [step(1, "DELETE FROM users")])).toThrow(/last used by a newer hortus/)
  expect(versionOf(newer)).toBe(OLDEST_SCHEMA_VERSION + 2)
  const older = oldestDatabase(withUser)
  raise(older, OLDEST_SCHEMA_VERSION - 1)
  expect(() => new Db(older, [step(1, "DELETE FROM users")])).toThrow(/cannot upgrade/)
  expect(inspect(older, (db) => db.prepare("SELECT id FROM users").all())).toEqual([{ id: "u1" }])
  const foreign = join(tempDir(), "other.sqlite")
  const other = new Database(foreign)
  other.exec("CREATE TABLE notes (text TEXT)")
  other.close()
  expect(() => new Db(foreign)).toThrow(/is not a hortus database/)
  expect(schemaOf(foreign).map((row) => row.name)).toEqual(["notes"])
})

test("migration files must be numbered one after another from the oldest supported schema", () => {
  const dir = tempDir()
  const name = (n: number, what: string) => `${String(OLDEST_SCHEMA_VERSION + n).padStart(4, "0")}-${what}.sql`
  writeFileSync(join(dir, name(1, "add-nickname")), "ALTER TABLE users ADD COLUMN nickname TEXT")
  writeFileSync(join(dir, "notes.txt"), "not a migration")
  expect(loadMigrations(pathToFileURL(`${dir}/`)).map((m) => [m.version, m.file])).toEqual([[OLDEST_SCHEMA_VERSION + 1, name(1, "add-nickname")]])
  writeFileSync(join(dir, name(3, "skipped-one")), "")
  expect(() => loadMigrations(pathToFileURL(`${dir}/`))).toThrow(`Rename the migration ${name(3, "skipped-one")} to ${name(2, "<what-it-changes>")}`)
})
