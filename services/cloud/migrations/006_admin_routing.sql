-- Gemini Bots Live Admin Provider & Model Routing Configuration

CREATE TABLE IF NOT EXISTS admin_routing_config (
  id TEXT PRIMARY KEY,
  mode TEXT NOT NULL DEFAULT 'auto',
  pinned_provider TEXT,
  provider_order_json JSONB NOT NULL DEFAULT '["runcrate","opencode","nvidia_nim"]'::jsonb,
  disabled_providers_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  global_model_override TEXT,
  model_overrides_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_by TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
