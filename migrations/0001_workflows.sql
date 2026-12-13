CREATE TABLE IF NOT EXISTS workflow_templates (
 slug TEXT PRIMARY KEY, name TEXT NOT NULL, draft TEXT NOT NULL,
 published TEXT, version INTEGER NOT NULL DEFAULT 0,
 key_hash TEXT NOT NULL, key_cipher TEXT NOT NULL,
 updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS workflow_requests (
 id TEXT PRIMARY KEY, template_slug TEXT NOT NULL, template_version INTEGER NOT NULL,
 snapshot TEXT NOT NULL, applicant_id TEXT NOT NULL, applicant_name TEXT NOT NULL,
 external_id TEXT NOT NULL, fields TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
 current_step INTEGER NOT NULL DEFAULT 1, revision INTEGER NOT NULL DEFAULT 0, last_action TEXT,
 notification_status TEXT NOT NULL DEFAULT 'waiting',
 created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), decided_at TEXT,
 UNIQUE(template_slug,external_id)
);
CREATE TABLE IF NOT EXISTS workflow_steps (
 request_id TEXT NOT NULL, position INTEGER NOT NULL, approver_id TEXT NOT NULL, approver_name TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('waiting','pending','approved','rejected','cancelled')),
 delivery_status TEXT NOT NULL DEFAULT 'waiting',message_id TEXT,decided_at TEXT,
 PRIMARY KEY(request_id,position)
);
CREATE TABLE IF NOT EXISTS workflow_events (
 id TEXT PRIMARY KEY, request_id TEXT NOT NULL, event_type TEXT NOT NULL, actor TEXT, message TEXT NOT NULL,
 created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS workflow_events_request_time ON workflow_events(request_id,created_at);
CREATE TABLE IF NOT EXISTS workflow_outbox (
 id TEXT PRIMARY KEY, unique_key TEXT NOT NULL UNIQUE,request_id TEXT NOT NULL,
 kind TEXT NOT NULL,position INTEGER,
 status TEXT NOT NULL DEFAULT 'pending',attempts INTEGER NOT NULL DEFAULT 0,
 next_attempt INTEGER NOT NULL DEFAULT 0,locked_until INTEGER NOT NULL DEFAULT 0,claim_token TEXT,last_error TEXT,
 created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS workflow_outbox_due ON workflow_outbox(status,next_attempt);
CREATE TABLE IF NOT EXISTS demo_sessions (
 token_hash TEXT PRIMARY KEY,account_id TEXT NOT NULL UNIQUE,name TEXT NOT NULL,expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS demo_applications (
 external_id TEXT PRIMARY KEY,account_id TEXT NOT NULL,feature TEXT NOT NULL,approval_id TEXT,status TEXT NOT NULL,
 created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE TABLE IF NOT EXISTS demo_permissions (
 account_id TEXT NOT NULL,feature TEXT NOT NULL,approval_id TEXT NOT NULL,granted_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
 PRIMARY KEY(account_id,feature)
);
CREATE TABLE IF NOT EXISTS demo_callback_receipts (event_id TEXT PRIMARY KEY,received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
