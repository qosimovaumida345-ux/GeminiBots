-- Gemini Bots v1.7.0 Correlation IDs & Structured Trace Columns for cloud_chat_audit

ALTER TABLE cloud_chat_audit ADD COLUMN IF NOT EXISTS trace_id TEXT;
ALTER TABLE cloud_chat_audit ADD COLUMN IF NOT EXISTS resolved_provider TEXT;
ALTER TABLE cloud_chat_audit ADD COLUMN IF NOT EXISTS resolved_model TEXT;
ALTER TABLE cloud_chat_audit ADD COLUMN IF NOT EXISTS failover_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE cloud_chat_audit ADD COLUMN IF NOT EXISTS ttft_ms INTEGER;
ALTER TABLE cloud_chat_audit ADD COLUMN IF NOT EXISTS routing_ms INTEGER;
ALTER TABLE cloud_chat_audit ADD COLUMN IF NOT EXISTS total_ms INTEGER;
ALTER TABLE cloud_chat_audit ADD COLUMN IF NOT EXISTS error_code TEXT;

CREATE INDEX IF NOT EXISTS idx_cloud_chat_audit_trace_id ON cloud_chat_audit(trace_id);
