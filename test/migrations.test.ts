import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import Database from "better-sqlite3"
import { afterEach, expect, test } from "vitest"

import { createContext } from "../src/daemon/context.ts"
import { dataSourceForToken } from "../src/daemon/core/data-sources.ts"
import { loadOrCreateMasterKey, sha256hex } from "../src/daemon/crypto.ts"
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

test("upgrading keeps the sign-ins of private web apps, and ends those that public ones had while they were private", () => {
  const path = oldestDatabase((db) => {
    db.prepare("INSERT INTO workspaces (id, name, owner_kind, owner_id, fs_path, created) VALUES ('w1', 'team', 'user', 'u1', '/w1', '')").run()
    for (const [id, visibility, port] of [
      ["diary", "private", 5000],
      ["blog", "public", 5001],
    ]) {
      db.prepare(
        `INSERT INTO workspace_web_sites (id, workspace_id, name, subdomain, command, port, visibility, created, updated)
         VALUES (?, 'w1', ?, ?, 'serve', ?, ?, '', '')`,
      ).run(id, id, id, port, visibility)
    }
  })
  const db = new Db(path)
  expect(db.all("SELECT id, sign_in_epoch, cache_mode FROM workspace_web_sites ORDER BY id")).toEqual([
    { id: "blog", sign_in_epoch: 1, cache_mode: "static_assets" },
    { id: "diary", sign_in_epoch: 0, cache_mode: "static_assets" },
  ])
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

test("upgrading from schema 20 renames dof tables, values, FTS index, event payloads, and legacy dof_blobs directory", () => {
  const dir = tempDir()
  const path = join(dir, "db.sqlite")
  const raw = new Database(path)
  raw.exec(oldestSchema)
  raw.pragma(`user_version = ${OLDEST_SCHEMA_VERSION}`)
  raw.close()
  new Db(
    path,
    loadMigrations().filter((m) => m.version <= 20),
  ).close()

  const legacyToken = "hortus_dof_legacytoken123"
  const legacy = new Database(path)
  legacy.exec(`
    INSERT INTO users (id, username, role, created) VALUES ('u1', 'alice', 'system_admin', '');
    INSERT INTO workspaces (id, name, owner_kind, owner_id, fs_path, created) VALUES ('w1', 'team', 'user', 'u1', '${join(dir, "ws")}', '');
    INSERT INTO dofs (id, name, kind, confidentiality, integrity, ingest_token_hash, created)
      VALUES ('dof_1', 'handbook', 'push', 'PRIVATE', 'CLEAN', '${sha256hex(legacyToken)}', '');
    INSERT INTO dof_documents (dof_id, doc_id, title, author, ts, integrity, body, metadata, updated)
      VALUES ('dof_1', 'doc-1', 'Runbook', 'alice', '2026-01-01T00:00:00Z', 'CLEAN', 'Restart the widget service cleanly.', '{}', '2026-01-01T00:00:00Z');
    INSERT INTO dof_attachments (id, dof_id, doc_id, filename, mime_type, size_bytes, sha256, blob_path, created)
      VALUES ('att_1', 'dof_1', 'doc-1', 'notes.txt', 'text/plain', 5, 'abc123', 'dof_1/abc123', '');
    INSERT INTO resource_acls (resource_kind, resource_id, principal_kind, principal_id) VALUES ('dof', 'dof_1', 'user', 'u1');
    INSERT INTO workspace_resources (workspace_id, resource_kind, resource_id) VALUES ('w1', 'dof', 'dof_1');
    INSERT INTO schedules (id, workspace_id, name, mode, prompt, check_kind, check_config, check_dof_id, check_cursor, rrule, dtstart, tzid, next_fire_at, created)
      VALUES ('sch_1', 'w1', 'watch', 'plan', 'Summarize.', 'dof', '{"query":"widget"}', 'dof_1', '{"updated":"2026-01-01T00:00:00Z","id":1}', 'FREQ=HOURLY', '2026-01-01T00:00:00', 'UTC', '2026-01-02T00:00:00Z', '');
    INSERT INTO schedule_check_runs (schedule_id, workspace_id, check_kind, mode, status, last_seen_at, exit_code, confidentiality, created)
      VALUES ('sch_1', 'w1', 'dof', 'plan', 'triggered', '2026-01-01T00:00:00Z', 1, 'PRIVATE', '2026-01-01T00:00:00Z');
    INSERT INTO sessions (id, workspace_id, initiator_user_id, current_actor_user_id, entry_mode, mode, status, title, created, updated)
      VALUES ('s1', 'w1', 'u1', 'u1', 'plan', 'plan', 'waiting', 'check', '', ''),
             ('s2', 'w1', 'u1', 'u1', 'plan', 'plan', 'waiting', 'http check', '', '');
    INSERT INTO session_accesses (session_id, source_kind, source_ref, confidentiality, integrity, pi_flagged, first_seen)
      VALUES ('s1', 'dof', 'dof_1', 'PRIVATE', 'CLEAN', 0, '');
    INSERT INTO approvals (id, kind, session_id, payload, status, created) VALUES
      ('a1', 'schedule_register', 's1', '{"schedule":{"checkKind":"dof","checkDofId":"dof_1"}}', 'pending', ''),
      ('a2', 'schedule_register', 's2', '{"schedule":{"checkKind":"http","checkDofId":null}}', 'pending', '');
    INSERT INTO session_events (session_id, seq, mode, kind, payload, created) VALUES
      ('s1', 1, 'plan', 'tool_call', '{"callId":"c1","name":"dof_read","args":{"dof_id":"dof_1","doc_id":"doc-1"}}', ''),
      ('s1', 2, 'plan', 'tool_result', '{"callId":"c1","name":"dof_read","output":"ok"}', ''),
      ('s1', 3, 'plan', 'tool_call', '{"callId":"c2","name":"request_schedule","args":{"check_kind":"dof","check_dof":"handbook"}}', ''),
      ('s1', 4, 'plan', 'system_notice', '{"subtype":"schedule_check_output","check":{"checkKind":"dof"}}', '');
    INSERT INTO subagent_runs (id, session_id, workspace_id, created_parent_event_seq, last_parent_tool_call_id, mode, agent_name, description, prompt, model_tier, status, delivered_at, created, started, updated)
      VALUES ('sa1', 's1', 'w1', 1, 'c0', 'plan', 'explore', 'look up', 'read doc', 'fast', 'completed', '', '', '', '');
    INSERT INTO subagent_events (run_id, session_id, seq, mode, kind, payload, created) VALUES
      ('sa1', 's1', 1, 'plan', 'tool_call', '{"callId":"sc1","name":"dof_search","args":{"dof_id":"dof_1","q":"widget"}}', ''),
      ('sa1', 's1', 2, 'plan', 'tool_result', '{"callId":"sc1","name":"dof_search","output":"ok"}', '');
  `)
  legacy.close()

  mkdirSync(join(dir, "dof_blobs", "dof_1"), { recursive: true })
  writeFileSync(join(dir, "dof_blobs", "dof_1", "abc123"), "hello")
  loadOrCreateMasterKey(join(dir, "master.key"), true)

  const ctx = createContext(dir)
  try {
    expect(ctx.db.get("SELECT id, name FROM data_sources WHERE id = 'dof_1'")).toEqual({ id: "dof_1", name: "handbook" })
    expect(ctx.db.get("SELECT data_source_id, doc_id FROM data_source_documents WHERE doc_id = 'doc-1'")).toEqual({
      data_source_id: "dof_1",
      doc_id: "doc-1",
    })
    expect(ctx.db.all("SELECT rowid FROM data_source_search_fts WHERE data_source_search_fts MATCH '\"widget\"'")).toHaveLength(1)
    expect(ctx.db.get("SELECT data_source_id, blob_path FROM data_source_attachments WHERE id = 'att_1'")).toEqual({
      data_source_id: "dof_1",
      blob_path: "dof_1/abc123",
    })
    expect(ctx.db.get("SELECT resource_kind FROM resource_acls WHERE resource_id = 'dof_1'")).toEqual({ resource_kind: "data_source" })
    expect(ctx.db.get("SELECT resource_kind FROM workspace_resources WHERE resource_id = 'dof_1'")).toEqual({ resource_kind: "data_source" })
    expect(ctx.db.get("SELECT check_kind, check_data_source_id FROM schedules WHERE id = 'sch_1'")).toEqual({
      check_kind: "data_source",
      check_data_source_id: "dof_1",
    })
    expect(ctx.db.get("SELECT check_kind FROM schedule_check_runs WHERE schedule_id = 'sch_1'")).toEqual({ check_kind: "data_source" })
    expect(ctx.db.get("SELECT source_kind FROM session_accesses WHERE session_id = 's1'")).toEqual({ source_kind: "data_source" })
    expect(JSON.parse(ctx.db.get<{ payload: string }>("SELECT payload FROM approvals WHERE id = 'a1'")!.payload)).toEqual({
      schedule: { checkKind: "data_source", checkDataSourceId: "dof_1" },
    })
    expect(JSON.parse(ctx.db.get<{ payload: string }>("SELECT payload FROM approvals WHERE id = 'a2'")!.payload)).toEqual({
      schedule: { checkKind: "http", checkDataSourceId: null },
    })
    expect(dataSourceForToken(ctx, "dof_1", `Bearer ${legacyToken}`).id).toBe("dof_1")
    const events = ctx.db.all<{ seq: number; payload: string }>("SELECT seq, payload FROM session_events WHERE session_id = 's1' ORDER BY seq")
    expect(events.map((e) => JSON.parse(e.payload))).toEqual([
      { callId: "c1", name: "data_source_read", args: { data_source_id: "dof_1", doc_id: "doc-1" } },
      { callId: "c1", name: "data_source_read", output: "ok" },
      { callId: "c2", name: "request_schedule", args: { check_kind: "data_source", check_data_source: "handbook" } },
      { subtype: "schedule_check_output", check: { checkKind: "data_source" } },
    ])
    const subEvents = ctx.db.all<{ seq: number; payload: string }>("SELECT seq, payload FROM subagent_events WHERE run_id = 'sa1' ORDER BY seq")
    expect(subEvents.map((e) => JSON.parse(e.payload))).toEqual([
      { callId: "sc1", name: "data_source_search", args: { data_source_id: "dof_1", q: "widget" } },
      { callId: "sc1", name: "data_source_search", output: "ok" },
    ])
    expect(existsSync(join(dir, "dof_blobs"))).toBe(false)
    expect(readFileSync(join(ctx.paths.dataSourceBlobs, "dof_1", "abc123"), "utf8")).toBe("hello")

    ctx.db.run("UPDATE data_source_documents SET body = 'Updated gadget runbook.' WHERE data_source_id = 'dof_1' AND doc_id = 'doc-1'")
    expect(ctx.db.all("SELECT rowid FROM data_source_search_fts WHERE data_source_search_fts MATCH '\"widget\"'")).toEqual([])
    expect(ctx.db.all("SELECT rowid FROM data_source_search_fts WHERE data_source_search_fts MATCH '\"gadget\"'")).toHaveLength(1)
    ctx.db.run("DELETE FROM data_source_documents WHERE data_source_id = 'dof_1' AND doc_id = 'doc-1'")
    expect(ctx.db.all("SELECT rowid FROM data_source_search_fts WHERE data_source_search_fts MATCH '\"gadget\"'")).toEqual([])
    expect(ctx.db.all("SELECT id FROM data_source_attachments WHERE data_source_id = 'dof_1'")).toEqual([])
  } finally {
    ctx.db.close()
  }
})

test("the link of an already synced GitHub issue moves to where the document preview looks for it", () => {
  const path = join(tempDir(), "db.sqlite")
  const raw = new Database(path)
  raw.exec(oldestSchema)
  raw.pragma(`user_version = ${OLDEST_SCHEMA_VERSION}`)
  raw.close()
  new Db(
    path,
    loadMigrations().filter((m) => m.version <= 22),
  ).close()
  const old = new Database(path)
  old.exec(`
    INSERT INTO integrations (id, name, platform, encrypted_config, created, updated) VALUES ('int', 'GitHub', 'github', x'', '', '');
    INSERT INTO data_sources (id, name, kind, integration_id, ingest_token_hash, confidentiality, integrity, created) VALUES
      ('gh', 'issues', 'github', 'int', NULL, 'PRIVATE', 'CLEAN', ''), ('push', 'wiki', 'push', NULL, 'hash', 'PRIVATE', 'CLEAN', '');
    INSERT INTO data_source_documents (data_source_id, doc_id, title, author, ts, integrity, body, metadata, updated) VALUES
      ('gh', 'o/r#1', 'Crash', '', '', 'CLEAN', '', '{"url":"https://github.com/o/r/issues/1","state":"closed"}', ''),
      ('gh', 'o/r#2', 'No link', '', '', 'CLEAN', '', '{"state":"open"}', ''),
      ('push', 'p', 'Page', '', '', 'CLEAN', '', '{"url":"kept as pushed"}', '');
  `)
  old.close()
  const db = new Db(path)
  const metadata = db.all<{ metadata: string }>("SELECT metadata FROM data_source_documents ORDER BY id").map((row) => JSON.parse(row.metadata))
  db.close()
  expect(metadata).toEqual([{ source_url: "https://github.com/o/r/issues/1", state: "closed" }, { state: "open" }, { url: "kept as pushed" }])
})

test("a request to change a schedule, waiting or decided, becomes a schedule change with the settings it would replace", () => {
  const path = join(tempDir(), "db.sqlite")
  const raw = new Database(path)
  raw.exec(oldestSchema)
  raw.pragma(`user_version = ${OLDEST_SCHEMA_VERSION}`)
  raw.close()
  new Db(
    path,
    loadMigrations().filter((m) => m.version <= 25),
  ).close()
  const old = new Database(path)
  const insert = (table: string, row: Record<string, string | number | null>) => {
    const keys = Object.keys(row)
    old.prepare(`INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).run(...Object.values(row))
  }
  insert("users", { id: "u1", username: "alice", role: "member", created: "" })
  insert("workspaces", { id: "w1", name: "team", owner_kind: "user", owner_id: "u1", fs_path: "/w1", created: "" })
  const session = {
    workspace_id: "w1",
    initiator_user_id: "u1",
    current_actor_user_id: "u1",
    entry_mode: "plan",
    mode: "plan",
    title: "",
    created: "",
    updated: "",
  }
  insert("sessions", { id: "s1", status: "awaiting_approval", ...session })
  insert("sessions", { id: "s2", status: "waiting", ...session })
  insert("schedules", {
    id: "sch",
    workspace_id: "w1",
    created_by_user_id: "u1",
    name: "nightly",
    mode: "plan",
    prompt: "New.",
    rrule: "FREQ=DAILY",
    dtstart: "2030-01-01T09:00:00",
    tzid: "UTC",
    next_fire_at: "",
    enabled: 0,
    revision: 4,
    created: "",
  })
  const payload = (schedule: object) => JSON.stringify({ callId: "c1", schedule: { name: "nightly", prompt: "New.", fromMode: "plan", ...schedule } })
  const record = JSON.stringify({ items: [], edits: {}, previousSchedule: { name: "nightly", prompt: "Old." } })
  const approval = { kind: "schedule_register", created: "" }
  const early = JSON.stringify({ ...JSON.parse(payload({ scheduleId: "sch" })), credentialIds: ["key"] })
  insert("approvals", { id: "waiting", session_id: "s1", status: "pending", payload: early, record, ...approval })
  insert("approvals", { id: "gone", session_id: "s2", status: "approved", payload: payload({ scheduleId: "deleted" }), record, ...approval })
  const edited = JSON.stringify({ ...JSON.parse(record), edits: { prompt: "Edited." } })
  insert("approvals", { id: "edited", session_id: "s2", status: "approved", payload: payload({ scheduleId: "sch" }), record: edited, ...approval })
  insert("approvals", { id: "new", session_id: "s2", status: "approved", payload: payload({}), record: '{"items":[],"edits":{}}', ...approval })
  const event = { mode: "plan", created: "" }
  const call = (args: object) => JSON.stringify({ callId: "c1", name: "request_schedule", args })
  insert("session_events", { session_id: "s1", seq: 1, kind: "tool_call", payload: call({ schedule_id: "sch", prompt: "New." }), ...event })
  insert("session_events", { session_id: "s2", seq: 1, kind: "tool_call", payload: call({ name: "nightly" }), ...event })
  insert("session_events", { session_id: "s2", seq: 2, kind: "tool_result", payload: '{"callId":"c1","name":"request_schedule","output":"ok"}', ...event })
  old.close()

  const db = new Db(path)
  const approvals = Object.fromEntries(
    db
      .all<{ id: string; kind: string; payload: string; record: string }>("SELECT id, kind, payload, record FROM approvals")
      .map((row) => [row.id, { kind: row.kind, schedule: JSON.parse(row.payload).schedule, record: JSON.parse(row.record) }]),
  )
  const events = db.all<{ payload: string }>("SELECT payload FROM session_events ORDER BY session_id, seq").map((row) => JSON.parse(row.payload))
  db.close()
  const { record: approved } = approvals.edited!
  expect(approved.schedule).toEqual({ name: "nightly", prompt: "Edited.", enabled: false, credentialIds: [], mcpServerIds: [] })
  expect(approved.edits).toEqual({ schedule: ["prompt"] })
  delete approvals.edited
  const asked = { name: "nightly", prompt: "New.", fromMode: "plan" }
  const target = { id: "sch", revision: 4, before: { name: "nightly", prompt: "Old.", enabled: false } }
  expect(approvals.waiting).toEqual({
    kind: "schedule_update",
    schedule: { ...asked, enabled: false, credentialIds: ["key"], mcpServerIds: [], target },
    record: { items: [], edits: {} },
  })
  expect(approvals.gone).toMatchObject({ kind: "schedule_update", schedule: { enabled: true, target: { id: "deleted", before: { prompt: "Old." } } } })
  expect(approvals.gone!.record).toMatchObject({ edits: {}, schedule: { name: "nightly", prompt: "New.", enabled: true } })
  expect(approvals.new).toEqual({ kind: "schedule_register", schedule: asked, record: { items: [], edits: {} } })
  expect(events).toEqual([
    { callId: "c1", name: "request_schedule_update", args: { schedule: "nightly", prompt: "New." } },
    { callId: "c1", name: "request_schedule", args: { name: "nightly" } },
    { callId: "c1", name: "request_schedule", output: "ok" },
  ])
})
