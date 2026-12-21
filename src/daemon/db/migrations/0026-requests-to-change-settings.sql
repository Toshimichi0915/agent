ALTER TABLE workspace_web_sites ADD COLUMN revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1);

CREATE TABLE approvals_new (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('plan_to_execution', 'add_credential', 'add_mcp_server', 'rollback_to_plan', 'schedule_register', 'schedule_update', 'web_site_register', 'web_site_update', 'service_register', 'service_update', 'classifier_override')),
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  requested_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'voided')),
  decided_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  reason TEXT,
  created TEXT NOT NULL,
  decided_at TEXT,
  record TEXT
);
INSERT INTO approvals_new SELECT * FROM approvals;
DROP TABLE approvals;
ALTER TABLE approvals_new RENAME TO approvals;
CREATE UNIQUE INDEX approvals_one_pending ON approvals(session_id) WHERE status = 'pending';

UPDATE approvals
SET kind = 'schedule_update',
  payload = json_remove(
    json_set(
      payload,
      '$.schedule.enabled', json(iif((SELECT enabled FROM schedules WHERE id = payload ->> '$.schedule.scheduleId') = 0, 'false', 'true')),
      '$.schedule.credentialIds', json(coalesce(payload -> '$.schedule.credentialIds', payload -> '$.credentialIds', '[]')),
      '$.schedule.mcpServerIds', json(coalesce(payload -> '$.schedule.mcpServerIds', payload -> '$.mcpServerIds', '[]')),
      '$.schedule.target', json_object(
        'id', payload ->> '$.schedule.scheduleId',
        'revision', coalesce((SELECT revision FROM schedules WHERE id = payload ->> '$.schedule.scheduleId'), 1)
      )
    ),
    '$.schedule.scheduleId'
  )
WHERE kind = 'schedule_register' AND payload ->> '$.schedule.scheduleId' IS NOT NULL;
UPDATE approvals
SET payload = json_set(
    payload,
    '$.schedule.target.before',
    json_set(record -> '$.previousSchedule', '$.enabled', json(iif(payload ->> '$.schedule.enabled', 'true', 'false')))
  ),
  record = json_remove(record, '$.previousSchedule')
WHERE kind = 'schedule_update' AND record -> '$.previousSchedule' IS NOT NULL;
UPDATE approvals
SET record = json_set(
    record,
    '$.schedule', json_set(
      json_remove(payload -> '$.schedule', '$.target', '$.upcoming', '$.fromMode'),
      '$.prompt', coalesce(record ->> '$.edits.prompt', payload ->> '$.schedule.prompt')
    ),
    '$.edits', json(iif(record ->> '$.edits.prompt' IS NULL, '{}', '{"schedule":["prompt"]}'))
  )
WHERE kind = 'schedule_update' AND status = 'approved' AND record IS NOT NULL;

UPDATE session_events
SET payload = json_set(payload, '$.name', 'request_schedule_update')
WHERE kind = 'tool_result'
  AND payload ->> '$.name' = 'request_schedule'
  AND payload ->> '$.callId' IN (
    SELECT c.payload ->> '$.callId' FROM session_events c
    WHERE c.session_id = session_events.session_id AND c.kind = 'tool_call' AND c.payload ->> '$.args.schedule_id' IS NOT NULL
  );
UPDATE session_events
SET payload = json_remove(
    json_set(
      payload,
      '$.name', 'request_schedule_update',
      '$.args.schedule', coalesce((SELECT name FROM schedules WHERE id = payload ->> '$.args.schedule_id'), payload ->> '$.args.schedule_id')
    ),
    '$.args.schedule_id'
  )
WHERE kind = 'tool_call' AND payload ->> '$.name' = 'request_schedule' AND payload ->> '$.args.schedule_id' IS NOT NULL;
