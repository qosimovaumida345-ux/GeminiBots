-- Gemini Bots Cloud Run Durable Checkpoints, Live Steering & Stall Watchdog Telemetry

ALTER TABLE runs ADD COLUMN IF NOT EXISTS checkpoint_json JSONB;
ALTER TABLE runs ADD COLUMN IF NOT EXISTS steering_queue_json JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE runs ADD COLUMN IF NOT EXISTS last_heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE runs ADD COLUMN IF NOT EXISTS resume_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE runs ADD COLUMN IF NOT EXISTS permission_profile TEXT NOT NULL DEFAULT 'auto_approve';
