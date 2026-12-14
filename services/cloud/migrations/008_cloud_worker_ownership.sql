-- Gemini Bots v1.4.3 Durable Cloud Worker Ownership & External Workspace File Store

ALTER TABLE runs ADD COLUMN IF NOT EXISTS worker_mode TEXT NOT NULL DEFAULT 'local_inline';
ALTER TABLE runs ADD COLUMN IF NOT EXISTS workflow_id TEXT;

CREATE INDEX IF NOT EXISTS idx_runs_status_heartbeat ON runs(status, last_heartbeat_at);
CREATE INDEX IF NOT EXISTS idx_runs_conv_seq ON runs(conversation_id, last_seq DESC);

CREATE TABLE IF NOT EXISTS run_workspace_files (
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  file_path TEXT NOT NULL,
  content TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (run_id, file_path)
);

CREATE INDEX IF NOT EXISTS idx_run_workspace_files_run ON run_workspace_files(run_id);
