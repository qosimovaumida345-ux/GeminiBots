-- Gemini Bots v1.0.7 Durable Cloud Background Runs & Offline Reconnect Sync

ALTER TABLE conversations ADD COLUMN IF NOT EXISTS bot_id TEXT;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS model_id TEXT;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

ALTER TABLE messages ADD COLUMN IF NOT EXISTS run_id TEXT;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS model_id TEXT;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS reasoning_summary TEXT;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS generated_images_json JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS citations_json JSONB NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE runs ADD COLUMN IF NOT EXISTS bot_id TEXT;
ALTER TABLE runs ADD COLUMN IF NOT EXISTS execution_mode TEXT NOT NULL DEFAULT 'execute';
ALTER TABLE runs ADD COLUMN IF NOT EXISTS reasoning_effort TEXT NOT NULL DEFAULT 'low';
ALTER TABLE runs ADD COLUMN IF NOT EXISTS user_prompt TEXT NOT NULL DEFAULT '';
ALTER TABLE runs ADD COLUMN IF NOT EXISTS system_prompt TEXT;
ALTER TABLE runs ADD COLUMN IF NOT EXISTS image_mode BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE runs ADD COLUMN IF NOT EXISTS workspace_context_json JSONB;
ALTER TABLE runs ADD COLUMN IF NOT EXISTS final_text TEXT;
ALTER TABLE runs ADD COLUMN IF NOT EXISTS reasoning_summary TEXT;
ALTER TABLE runs ADD COLUMN IF NOT EXISTS pending_patches_json JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE runs ADD COLUMN IF NOT EXISTS generated_images_json JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE runs ADD COLUMN IF NOT EXISTS citations_json JSONB NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE runs ADD COLUMN IF NOT EXISTS error_message TEXT;
ALTER TABLE runs ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

CREATE INDEX IF NOT EXISTS idx_runs_user_updated ON runs(user_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_conv_updated ON runs(conversation_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_messages_conv_created ON messages(conversation_id, created_at ASC);
