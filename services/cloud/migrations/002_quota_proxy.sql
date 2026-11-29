-- Gemini Bots Cloud Quota Proxy, UZS Tiers, Activation Codes & Direct Plan Grants

ALTER TABLE entitlements ADD COLUMN IF NOT EXISTS plan_expires_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS daily_token_usage (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  usage_date DATE NOT NULL,
  tokens_used BIGINT NOT NULL DEFAULT 0,
  requests_count INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, usage_date)
);

CREATE TABLE IF NOT EXISTS activation_codes (
  id TEXT PRIMARY KEY,
  code_hash TEXT NOT NULL UNIQUE,
  code_preview TEXT NOT NULL,
  plan_code TEXT NOT NULL,
  duration_days INTEGER NOT NULL DEFAULT 30,
  target_email TEXT,
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  redeemed_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  redeemed_by_email TEXT,
  redeemed_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS pending_plan_grants (
  email TEXT PRIMARY KEY,
  plan_code TEXT NOT NULL,
  duration_days INTEGER,
  granted_by_email TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
