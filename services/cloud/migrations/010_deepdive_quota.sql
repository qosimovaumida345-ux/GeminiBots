-- Daily DeepDive active usage time (in seconds) per user for Basic (10 min/day) / Pro / Max / Ultra quotas

CREATE TABLE IF NOT EXISTS daily_deepdive_usage (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  usage_date DATE NOT NULL,
  seconds_used INTEGER NOT NULL DEFAULT 0,
  turns_count INTEGER NOT NULL DEFAULT 0,
  last_activity_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, usage_date)
);
