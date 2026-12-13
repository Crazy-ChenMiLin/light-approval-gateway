-- Existing deployments already contain these tables. Keep the initial schema reproducible.
CREATE TABLE IF NOT EXISTS approval_requests (
 id TEXT PRIMARY KEY,title TEXT NOT NULL,applicant TEXT NOT NULL,approver_user_id TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','delivery_failed')),
 message_id TEXT,created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,decided_at TEXT
);
CREATE TABLE IF NOT EXISTS approval_events (
 id TEXT PRIMARY KEY,approval_id TEXT,event_type TEXT NOT NULL,actor TEXT,status TEXT,message TEXT NOT NULL,
 created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS approval_events_request_time ON approval_events(approval_id,created_at);
