import { mkdirSync, writeFileSync } from "node:fs"

export const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mNk+M9Qz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC", "base64")
const at = (minutesAgo = 0) => new Date(Date.now() - minutesAgo * 60_000).toISOString()

function insert(db, table, row) {
  const keys = Object.keys(row)
  db.prepare(`INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).run(
    ...keys.map((key) => (typeof row[key] === "object" && row[key] !== null ? JSON.stringify(row[key]) : row[key])),
  )
}

export function seedSession(db, { id, workspaceId, userId = null, events = [], accesses = [], approval, minutesAgo = 5, ...columns }) {
  insert(db, "sessions", {
    id,
    workspace_id: workspaceId,
    initiator_user_id: userId,
    current_actor_user_id: userId,
    entry_mode: "plan",
    mode: "plan",
    status: "waiting",
    title: id,
    created: at(minutesAgo),
    updated: at(minutesAgo),
    ...columns,
  })
  for (const [index, [mode, kind, payload]] of events.entries())
    insert(db, "session_events", { session_id: id, seq: index + 1, mode, kind, payload, created: at(minutesAgo) })
  for (const access of accesses) insert(db, "session_accesses", { session_id: id, pi_flagged: 0, first_seen: at(minutesAgo), ...access })
  if (approval)
    insert(db, "approvals", { id: `a_${id}`, session_id: id, requested_by_user_id: userId, status: "pending", created: at(minutesAgo), ...approval })
}

export function seedBlob(home, sessionId, blobId, data = PNG) {
  mkdirSync(`${home}/session_blobs/${sessionId}`, { recursive: true })
  writeFileSync(`${home}/session_blobs/${sessionId}/${blobId}`, data)
}

export function seedNotification(db, row) {
  insert(db, "notifications", { read: 0, created: at(1), ...row })
}

export function seedSchedule(db, { id, workspaceId, userId, ...columns }) {
  insert(db, "schedules", {
    id,
    workspace_id: workspaceId,
    created_by_user_id: userId,
    name: id,
    mode: "plan",
    prompt: "Summarize what changed.",
    rrule: "FREQ=DAILY;BYHOUR=9;BYMINUTE=0",
    dtstart: "2026-01-01T09:00:00",
    tzid: "UTC",
    next_fire_at: new Date(Date.now() + 86_400_000).toISOString(),
    created: at(60),
    ...columns,
  })
}
