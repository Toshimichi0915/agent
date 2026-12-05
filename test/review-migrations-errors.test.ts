import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import Database from "better-sqlite3"
import { afterEach, expect, test } from "vitest"

import { Db, OLDEST_SCHEMA_VERSION, type Migration } from "../src/daemon/db/index.ts"

const oldestSchema = readFileSync(new URL(`./fixtures/schema-${OLDEST_SCHEMA_VERSION}.sql`, import.meta.url), "utf8")
const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function oldestDatabase(): string {
  mkdirSync(join(process.cwd(), ".tmp"), { recursive: true })
  const dir = mkdtempSync(join(process.cwd(), ".tmp", "review-migrations-"))
  dirs.push(dir)
  const path = join(dir, "db.sqlite")
  const db = new Database(path)
  db.exec(oldestSchema)
  db.pragma(`user_version = ${OLDEST_SCHEMA_VERSION}`)
  db.prepare("INSERT INTO users (id, username, role, created) VALUES ('u1', 'alice', 'member', '')").run()
  db.prepare("INSERT INTO passkeys (id, user_id, public_key, counter, created) VALUES ('p1', 'u1', 'key', 0, '')").run()
  db.close()
  return path
}

const step = (sql: string): Migration => ({ version: OLDEST_SCHEMA_VERSION + 1, file: "0014-step.sql", sql })

function openError(path: string, sql: string): string {
  try {
    new Db(path, [step(sql)]).close()
  } catch (e) {
    return (e as Error).message
  }
  return "no error"
}

test("a migration that commits on its own is named in the error, which does not claim the database was left unchanged", () => {
  const failedLater = openError(oldestDatabase(), "DELETE FROM passkeys; COMMIT; SELECT nonsense FROM nowhere")
  expect(failedLater).toContain("0014-step.sql")
  expect(failedLater).not.toContain("was left at schema")
  expect(openError(oldestDatabase(), "DELETE FROM passkeys; COMMIT;")).toContain("0014-step.sql")
})

test("an upgrade whose foreign keys no longer match a parent key says which database failed to upgrade and that it was left unchanged", () => {
  const path = oldestDatabase()
  const message = openError(
    path,
    `CREATE TABLE users_new (id TEXT, username TEXT, role TEXT, created TEXT);
     INSERT INTO users_new SELECT id, username, role, created FROM users;
     DROP TABLE users;
     ALTER TABLE users_new RENAME TO users;`,
  )
  expect(message).toContain(path)
  expect(message).toContain(`left at schema ${OLDEST_SCHEMA_VERSION}`)
})
