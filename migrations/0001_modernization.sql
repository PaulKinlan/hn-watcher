-- Additive schema modernization for HN Watcher on Cloudflare D1.
-- Preserves all 5 migrated tables (users, watched_users, watched_items, activity_events, push_subscriptions)
-- and adds keyword/domain watchlists, quiet hours, unread tracking, deduplication, and indexes.

-- 1. Keyword / Domain Watchlists
CREATE TABLE IF NOT EXISTS watched_keywords (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL REFERENCES users(id),
  pattern TEXT NOT NULL,
  match_type TEXT NOT NULL DEFAULT 'keyword',
  last_matched_ids TEXT DEFAULT '[]',
  added_at TEXT DEFAULT (datetime('now')),
  last_checked_at TEXT,
  UNIQUE(user_id, pattern, match_type)
);

-- 2. Cron execution observability log
CREATE TABLE IF NOT EXISTS cron_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  finished_at TEXT,
  status TEXT NOT NULL DEFAULT 'running',
  users_checked INTEGER NOT NULL DEFAULT 0,
  items_checked INTEGER NOT NULL DEFAULT 0,
  keywords_checked INTEGER NOT NULL DEFAULT 0,
  events_created INTEGER NOT NULL DEFAULT 0,
  pushes_sent INTEGER NOT NULL DEFAULT 0,
  error TEXT
);

-- 3. New columns on users (auth linking, quiet hours, unread marker)
ALTER TABLE users ADD COLUMN email TEXT;
ALTER TABLE users ADD COLUMN github_id TEXT;
ALTER TABLE users ADD COLUMN quiet_hours_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN quiet_start_hour INTEGER NOT NULL DEFAULT 22;
ALTER TABLE users ADD COLUMN quiet_end_hour INTEGER NOT NULL DEFAULT 7;
ALTER TABLE users ADD COLUMN timezone_offset_minutes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN last_read_event_id INTEGER NOT NULL DEFAULT 0;

-- 4. Deduplication key on activity_events
ALTER TABLE activity_events ADD COLUMN dedup_key TEXT;

-- 5. Indexes for fast timeline pagination, deduplication, and auth lookups
CREATE INDEX IF NOT EXISTS idx_activity_events_user_id ON activity_events(user_id, id DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_activity_events_dedup ON activity_events(user_id, dedup_key) WHERE dedup_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_watched_keywords_user ON watched_keywords(user_id);
CREATE INDEX IF NOT EXISTS idx_users_email ON users(email) WHERE email IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_users_github_id ON users(github_id) WHERE github_id IS NOT NULL;
