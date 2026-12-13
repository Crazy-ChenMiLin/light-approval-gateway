CREATE TABLE IF NOT EXISTS workflow_decision_fields (
    request_id TEXT PRIMARY KEY REFERENCES workflow_requests(id) ON DELETE CASCADE,
    fields TEXT NOT NULL
);
