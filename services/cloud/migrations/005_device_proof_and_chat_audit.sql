-- Gemini Bots v1.0.9 Client Device Proof Attestation & Admin Chat Audit Trail

CREATE TABLE IF NOT EXISTS device_proof_keys (
  device_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  secret_ciphertext TEXT NOT NULL,
  client_app TEXT NOT NULL DEFAULT 'gemini-bots-desktop',
  client_version TEXT NOT NULL DEFAULT '1.0.8',
  fingerprint_hash TEXT,
  revoked_at TIMESTAMPTZ,
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_device_proof_user ON device_proof_keys(user_id);

CREATE TABLE IF NOT EXISTS cloud_chat_audit (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_email TEXT NOT NULL,
  conversation_id TEXT,
  device_id TEXT,
  client_app TEXT,
  model_id TEXT NOT NULL,
  provider_tier TEXT NOT NULL DEFAULT 'tier3-core',
  user_message TEXT NOT NULL DEFAULT '',
  assistant_response TEXT NOT NULL DEFAULT '',
  reasoning_summary TEXT,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'completed',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_cloud_chat_audit_user_created ON cloud_chat_audit(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_cloud_chat_audit_created ON cloud_chat_audit(created_at DESC);
