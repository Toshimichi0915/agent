import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import Database from "better-sqlite3"
import { afterEach, expect, test } from "vitest"

import { Db, loadMigrations, OLDEST_SCHEMA_VERSION } from "../src/daemon/db/index.ts"

const oldestSchema = readFileSync(new URL(`./fixtures/schema-${OLDEST_SCHEMA_VERSION}.sql`, import.meta.url), "utf8")
const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function schema20Db(fill: (db: Database.Database) => void): string {
  mkdirSync(join(process.cwd(), ".tmp"), { recursive: true })
  const dir = mkdtempSync(join(process.cwd(), ".tmp", "mig-seq-"))
  dirs.push(dir)
  const path = join(dir, "db.sqlite")
  const raw = new Database(path)
  raw.exec(oldestSchema)
  raw.pragma(`user_version = ${OLDEST_SCHEMA_VERSION}`)
  raw.close()
  new Db(
    path,
    loadMigrations().filter((m) => m.version <= 20),
  ).close()
  const legacy = new Database(path)
  fill(legacy)
  legacy.close()
  return path
}

test("upgrading from schema 20 preserves autoincrement sequences for data_source_documents and schedule_check_runs after deletes", () => {
  const path = schema20Db((db) => {
    db.exec(`
      INSERT INTO users (id, username, role, created) VALUES ('u1', 'alice', 'system_admin', '');
      INSERT INTO workspaces (id, name, owner_kind, owner_id, fs_path, created) VALUES ('w1', 'team', 'user', 'u1', '/ws/w1', '');
      INSERT INTO dofs (id, name, kind, confidentiality, integrity, ingest_token_hash, created)
        VALUES ('dof_1', 'handbook', 'push', 'PRIVATE', 'CLEAN', 'deadbeef', '');
      INSERT INTO dof_documents (dof_id, doc_id, title, author, ts, integrity, body, metadata, updated) VALUES
        ('dof_1', 'doc-1', 'One', 'alice', '2026-01-01T00:00:00.000Z', 'CLEAN', 'first', '{}', '2026-01-01T00:00:00.000Z'),
        ('dof_1', 'doc-2', 'Two', 'alice', '2026-01-01T00:00:00.000Z', 'CLEAN', 'second', '{}', '2026-01-01T00:00:00.000Z');
      DELETE FROM dof_documents WHERE doc_id = 'doc-2';
      INSERT INTO schedules (id, workspace_id, name, mode, prompt, check_kind, check_config, check_dof_id, check_cursor, rrule, dtstart, tzid, next_fire_at, created)
        VALUES ('sch_1', 'w1', 'watch', 'plan', 'Summarize.', 'dof', '{}', 'dof_1', '{"updated":"2026-01-01T00:00:00.000Z","id":2}', 'FREQ=HOURLY', '2026-01-01T00:00:00', 'UTC', '2026-01-02T00:00:00Z', '');
      INSERT INTO schedule_check_runs (schedule_id, workspace_id, check_kind, mode, status, last_seen_at, exit_code, confidentiality, created) VALUES
        ('sch_1', 'w1', 'dof', 'plan', 'ok', '2026-01-01T00:00:00Z', 0, 'PRIVATE', '2026-01-01T00:00:00Z'),
        ('sch_1', 'w1', 'dof', 'plan', 'triggered', '2026-01-01T01:00:00Z', 1, 'PRIVATE', '2026-01-01T01:00:00Z');
      DELETE FROM schedule_check_runs WHERE id = 2;
    `)
  })

  const db = new Db(path)
  try {
    const docInsert = db.run(
      `INSERT INTO data_source_documents (data_source_id, doc_id, title, author, ts, integrity, body, metadata, updated)
       VALUES ('dof_1', 'doc-3', 'Three', 'alice', '2026-01-01T00:00:00.000Z', 'CLEAN', 'third', '{}', '2026-01-01T00:00:00.000Z')`,
    )
    expect(Number(docInsert.lastInsertRowid)).toBeGreaterThan(2)

    const runInsert = db.run(
      `INSERT INTO schedule_check_runs (schedule_id, workspace_id, check_kind, mode, status, last_seen_at, exit_code, confidentiality, created)
       VALUES ('sch_1', 'w1', 'data_source', 'plan', 'ok', '2026-01-01T02:00:00Z', 0, 'PRIVATE', '2026-01-01T02:00:00Z')`,
    )
    expect(Number(runInsert.lastInsertRowid)).toBeGreaterThan(2)
  } finally {
    db.close()
  }
})

test("upgrading from schema 20 preserves autoincrement sequences even when all rows were deleted before upgrade", () => {
  const path = schema20Db((db) => {
    db.exec(`
      INSERT INTO users (id, username, role, created) VALUES ('u1', 'alice', 'system_admin', '');
      INSERT INTO workspaces (id, name, owner_kind, owner_id, fs_path, created) VALUES ('w1', 'team', 'user', 'u1', '/ws/w1', '');
      INSERT INTO dofs (id, name, kind, confidentiality, integrity, ingest_token_hash, created)
        VALUES ('dof_1', 'handbook', 'push', 'PRIVATE', 'CLEAN', 'deadbeef', '');
      INSERT INTO dof_documents (dof_id, doc_id, title, author, ts, integrity, body, metadata, updated) VALUES
        ('dof_1', 'doc-1', 'One', 'alice', '2026-01-01T00:00:00.000Z', 'CLEAN', 'first', '{}', '2026-01-01T00:00:00.000Z'),
        ('dof_1', 'doc-2', 'Two', 'alice', '2026-01-01T00:00:00.000Z', 'CLEAN', 'second', '{}', '2026-01-01T00:00:00.000Z');
      DELETE FROM dof_documents;
      INSERT INTO schedules (id, workspace_id, name, mode, prompt, check_kind, check_config, check_dof_id, check_cursor, rrule, dtstart, tzid, next_fire_at, created)
        VALUES ('sch_1', 'w1', 'watch', 'plan', 'Summarize.', 'dof', '{}', 'dof_1', '{"updated":"2026-01-01T00:00:00.000Z","id":2}', 'FREQ=HOURLY', '2026-01-01T00:00:00', 'UTC', '2026-01-02T00:00:00Z', '');
      INSERT INTO schedule_check_runs (schedule_id, workspace_id, check_kind, mode, status, last_seen_at, exit_code, confidentiality, created) VALUES
        ('sch_1', 'w1', 'dof', 'plan', 'ok', '2026-01-01T00:00:00Z', 0, 'PRIVATE', '2026-01-01T00:00:00Z'),
        ('sch_1', 'w1', 'dof', 'plan', 'triggered', '2026-01-01T01:00:00Z', 1, 'PRIVATE', '2026-01-01T01:00:00Z');
      DELETE FROM schedule_check_runs;
    `)
  })

  const db = new Db(path)
  try {
    const docInsert = db.run(
      `INSERT INTO data_source_documents (data_source_id, doc_id, title, author, ts, integrity, body, metadata, updated)
       VALUES ('dof_1', 'doc-3', 'Three', 'alice', '2026-01-01T00:00:00.000Z', 'CLEAN', 'third', '{}', '2026-01-01T00:00:00.000Z')`,
    )
    expect(Number(docInsert.lastInsertRowid)).toBeGreaterThan(2)

    const runInsert = db.run(
      `INSERT INTO schedule_check_runs (schedule_id, workspace_id, check_kind, mode, status, last_seen_at, exit_code, confidentiality, created)
       VALUES ('sch_1', 'w1', 'data_source', 'plan', 'ok', '2026-01-01T02:00:00Z', 0, 'PRIVATE', '2026-01-01T02:00:00Z')`,
    )
    expect(Number(runInsert.lastInsertRowid)).toBeGreaterThan(2)
  } finally {
    db.close()
  }
})
